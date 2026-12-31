/* #3992 — a fork on a row that OTHER books link to carries those books with it.

   Book One keeps `u_shared`, Book Two DECLINED it, Book Three links to Book Two
   (the real linker builds this chain: the stable-key pass prefers the most recent
   earlier book). Redesigning Book Two must (a) never touch Book One's
   `qwen-u_shared.pt`, and (b) move Book Three to the new uuid in the SAME locked
   write, because it is Book Two's voice it follows. Chains of several links all
   move; a row that does not (or no longer) follow stays put.

   The decline is SEEDED, as one made before "Don't reuse" separated a row itself
   (the decline route now does, cast-decline-voice-link.test.ts), so the row's
   next design runs the same separation step once (mustSeparateOnDesign).

   Sidecar mocked as in qwen-voice.declined-fork.test.ts: it writes the voice it is
   asked for with DIFFERENT bytes, so an overwrite of Book One shows up as bytes. */

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';
import { withCapacityRetry } from '../gpu/capacity-retry.js';

vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>();
  return {
    ...actual,
    fetch: (...args: unknown[]) =>
      (globalThis.fetch as unknown as (...a: unknown[]) => unknown)(...args),
  };
});

const { synthesize } = vi.hoisted(() => ({ synthesize: vi.fn() }));
/* Runs once, just before the separation takes its book-ops: lets a test change a
   book in the window between the lock-free follower plan and the locked step. */
const beforeCopy = vi.hoisted(() => ({ fn: null as (() => void) | null }));
vi.mock('../workspace/book-op-lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/book-op-lock.js')>();
  const withBookOps: typeof actual.withBookOps = (bookIds, fn, opts) => {
    if (beforeCopy.fn) {
      const run = beforeCopy.fn;
      beforeCopy.fn = null;
      run();
    }
    return actual.withBookOps(bookIds, fn, opts);
  };
  return { ...actual, withBookOps };
});
/* Fails any fs write whose path contains this text (an EBUSY from a scanner), to
   prove the fork's failure paths: a cast.json write is the only writeFile under it. */
const failWriteIn = vi.hoisted(() => ({ text: null as string | null }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const copyFile = async (src: unknown, dest: unknown, mode?: number) =>
    actual.copyFile(src as string, dest as string, mode);
  const writeFile = async (path: unknown, ...rest: unknown[]) => {
    if (failWriteIn.text && String(path).includes(failWriteIn.text)) {
      throw Object.assign(new Error(`EBUSY: resource busy or locked, open '${String(path)}'`), {
        code: 'EBUSY',
        syscall: 'open',
        path: String(path),
      });
    }
    return (actual.writeFile as (...a: unknown[]) => Promise<void>)(path, ...rest);
  };
  return { ...actual, default: { ...actual, copyFile, writeFile }, copyFile, writeFile };
});
vi.mock('../tts/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tts/index.js')>();
  return { ...actual, selectTtsProvider: vi.fn(() => ({ synthesize })) };
});
vi.mock('../gpu/gpu-load.js', () => ({
  withGpuLoad: (fn: () => Promise<unknown>) => fn(),
  GpuBusyError: class GpuBusyError extends Error {
    code = 'GPU_BUSY';
  },
}));
vi.mock('../gpu/sidecar-vram-sample.js', () => ({ maybeSampleSidecarEngine: async () => {} }));
vi.mock('../gpu/capacity-retry.js', () => ({ withCapacityRetry: vi.fn() }));

const AUTHOR = 'Della Renwick';
const SERIES = 'The Hollow Tide';
const QWEN_KEY = 'qwen3-tts-0.6b';
const ORIG_PT = Buffer.from('BOOK-ONE-ORIGINAL-PT');
const ORIG_JSON = Buffer.from('{"voiceId":"qwen-u_shared","instruct":"book one"}');
const NEW_PT = Buffer.from('REDESIGNED-BY-SIDECAR');

const TITLES = ['Book One', 'Book Two', 'Book Three', 'Book Four'] as const;
type Title = (typeof TITLES)[number];

let workspaceRoot: string;
let audioDir: string;
let app: Express;
const ids = {} as Record<Title, string>;
let requestedVoiceIds: string[];
/* #4028 — the sidecar renders to a private staging key; the id a design LANDED on
   is the response's voiceId. */
let landedVoiceIds: string[];
const fetchMock = vi.fn();

const qwenDir = () => join(workspaceRoot, 'voices', 'qwen');
const bookDir = (title: string) => join(workspaceRoot, 'books', AUTHOR, SERIES, title);
const castPath = (title: string) => join(bookDir(title), '.audiobook', 'cast.json');
const rowsOf = (title: string): Array<Record<string, any>> =>
  JSON.parse(readFileSync(castPath(title), 'utf8')).characters;
const readRow = (title: string): Record<string, any> => rowsOf(title)[0];
const writeRows = (title: string, rows: Array<Record<string, unknown>>) =>
  writeFileSync(castPath(title), JSON.stringify({ characters: rows }));

function writeBook(title: Title, rows: Array<Record<string, unknown>>) {
  const dir = bookDir(title);
  mkdirSync(join(dir, '.audiobook'), { recursive: true });
  writeFileSync(
    join(dir, '.audiobook', 'state.json'),
    JSON.stringify({
      bookId: ids[title],
      manuscriptId: `m_${ids[title]}`,
      title,
      author: AUTHOR,
      series: SERIES,
      seriesPosition: TITLES.indexOf(title) + 1,
      isStandalone: false,
      manuscriptFile: 'manuscript.txt',
      castConfirmed: true,
      chapters: [],
      language: 'en',
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  writeFileSync(join(dir, 'manuscript.txt'), 'placeholder');
  writeRows(title, rows);
}

const baseRow = {
  id: 'wren',
  name: 'Wren',
  role: 'supporting',
  color: 'sky',
  voiceId: 'v_wren',
  voiceUuid: 'u_shared',
  voiceStyle: 'a bright voice',
  evidence: [{ quote: '"Hello there."' }],
};
const linkTo = (title: Title, characterId = 'wren') => ({
  matchedFrom: { bookId: ids[title], characterId, bookTitle: title, confidence: 1 },
});

/* One / Two (declined One) / Three (links Two) [/ Four (links Three)] */
function seedChain(opts: { four?: boolean } = {}) {
  rmSync(join(workspaceRoot, 'books'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  rmSync(join(workspaceRoot, 'voices'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  writeBook('Book One', [{ ...baseRow }]);
  writeBook('Book Two', [{ ...baseRow, declinedVoiceFrom: [ids['Book One']] }]);
  writeBook('Book Three', [{ ...baseRow, ...linkTo('Book Two') }]);
  if (opts.four) writeBook('Book Four', [{ ...baseRow, ...linkTo('Book Three') }]);
  mkdirSync(qwenDir(), { recursive: true });
  writeFileSync(join(qwenDir(), 'qwen-u_shared.pt'), ORIG_PT);
  writeFileSync(join(qwenDir(), 'qwen-u_shared.json'), ORIG_JSON);
}

const pcm = () => new Uint8Array(24_000 * 2 * 0.3);

beforeAll(async () => {
  process.env.CASTWRIGHT_VRAM_SAMPLE = '0';
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-declined-chain-'));
  audioDir = mkdtempSync(join(tmpdir(), 'audiobook-declined-chain-audio-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  process.env.VOICE_SAMPLE_AUDIO_DIR = audioDir;
  vi.stubGlobal('fetch', fetchMock);

  const { qwenVoiceRouter } = await import('./qwen-voice.js');
  const { makeBookId } = await import('../workspace/paths.js');
  for (const t of TITLES) ids[t] = makeBookId(AUTHOR, SERIES, t);
  app = express();
  app.use(express.json());
  app.use('/api/books', qwenVoiceRouter);
});

beforeEach(() => {
  beforeCopy.fn = null;
  failWriteIn.text = null;
  requestedVoiceIds = [];
  landedVoiceIds = [];
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (_url: unknown, init: { body?: string } | undefined) => {
    let voiceId: string | undefined;
    try {
      const b = JSON.parse(init?.body ?? '{}');
      voiceId = b.variantVoiceId ?? b.voiceId;
    } catch {
      /* not a design call */
    }
    if (voiceId && !String(_url).includes('evict')) {
      requestedVoiceIds.push(voiceId);
      mkdirSync(qwenDir(), { recursive: true });
      writeFileSync(join(qwenDir(), `${voiceId}.pt`), NEW_PT);
    }
    const bytes = pcm();
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'Content-Type': 'audio/L16', 'X-Sample-Rate': '24000' }),
      arrayBuffer: async () => bytes.buffer,
      json: async () => ({}),
    };
  });
  synthesize.mockReset();
  vi.mocked(withCapacityRetry).mockReset();
  vi.mocked(withCapacityRetry).mockImplementation((doPost, opts) => doPost(opts.signal));
});

afterAll(() => {
  vi.unstubAllGlobals();
  rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  rmSync(audioDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
  delete process.env.VOICE_SAMPLE_AUDIO_DIR;
});

const design = (title: Title, extra: Record<string, unknown> = {}) =>
  request(app)
    .post(`/api/books/${ids[title]}/cast/wren/design-voice`)
    .send({ sampleVoiceId: 'v_wren', modelKey: QWEN_KEY, ...extra })
    .then((res) => {
      if (typeof res.body?.voiceId === 'string') landedVoiceIds.push(res.body.voiceId);
      return res;
    });

const book1Intact = () =>
  readFileSync(join(qwenDir(), 'qwen-u_shared.pt')).equals(ORIG_PT) &&
  readFileSync(join(qwenDir(), 'qwen-u_shared.json')).equals(ORIG_JSON);

describe('#3992 — Book Three follows Book Two when Book Two forks', () => {
  it('redesigning the middle book leaves Book One’s bytes alone and moves Book Three with it', async () => {
    seedChain();
    const res = await design('Book Two');
    expect(res.status).toBe(200);

    expect(landedVoiceIds).toHaveLength(1);
    const fresh = /^qwen-(.+)$/.exec(landedVoiceIds[0])![1];
    expect(fresh).not.toBe('u_shared');

    expect(book1Intact()).toBe(true);
    expect(readRow('Book One').voiceUuid).toBe('u_shared');
    expect(readRow('Book Two').voiceUuid).toBe(fresh);
    expect(readRow('Book Three').voiceUuid).toBe(fresh);
    /* Three keeps its link: it still follows Two, now on Two's new voice */
    expect(readRow('Book Three').matchedFrom.bookId).toBe(ids['Book Two']);
    /* Three plays the copy of Book One's voice until the redesign lands, then the redesign */
    expect(existsSync(join(qwenDir(), `qwen-${fresh}.pt`))).toBe(true);
  });

  it('the fork carries the whole chain: a row two links down (Four links Three) moves too', async () => {
    seedChain({ four: true });
    expect((await design('Book Two')).status).toBe(200);
    const fresh = readRow('Book Two').voiceUuid;
    expect(fresh).not.toBe('u_shared');
    expect(readRow('Book Three').voiceUuid).toBe(fresh);
    expect(readRow('Book Four').voiceUuid).toBe(fresh);
    expect(readRow('Book Four').matchedFrom.bookId).toBe(ids['Book Three']);
    expect(readRow('Book One').voiceUuid).toBe('u_shared');
    expect(book1Intact()).toBe(true);
  });

  it('a row two links down whose book becomes unreadable in between fails the fork; nothing is written', async () => {
    seedChain({ four: true });
    beforeCopy.fn = () => writeFileSync(castPath('Book Four'), '{"characters":[');
    const res = await design('Book Two');
    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/: the book ".+" could not be read/);
    expect(requestedVoiceIds.every((k) => k.startsWith('qwen-staging-'))).toBe(true); // #4028: only a staged render, removed
    expect(readRow('Book Two').voiceUuid).toBe('u_shared');
    expect(readRow('Book Three').voiceUuid).toBe('u_shared');
    expect(readdirSync(qwenDir()).filter((f) => f.endsWith('.pt'))).toEqual(['qwen-u_shared.pt']);
    expect(book1Intact()).toBe(true);
  });

  it('a link cycle terminates: a row that names its own book (no characterId) is moved once, not looped on', async () => {
    seedChain();
    /* Book Three has two rows sharing the voice: wren links Book Two, wren_b links
       Book Three itself with no characterId, which matches both of Three's rows. */
    writeRows('Book Three', [
      { ...baseRow, ...linkTo('Book Two') },
      { ...baseRow, id: 'wren_b', matchedFrom: { bookId: ids['Book Three'], bookTitle: 'Book Three', confidence: 1 } },
    ]);
    const res = await design('Book Two');
    expect(res.status).toBe(200);
    const fresh = readRow('Book Two').voiceUuid;
    expect(fresh).not.toBe('u_shared');
    expect(rowsOf('Book Three').map((r) => r.voiceUuid)).toEqual([fresh, fresh]);
    expect(book1Intact()).toBe(true);
  });

  it('a row that links a DIFFERENT character of Book Two does not follow', async () => {
    seedChain();
    writeRows('Book Two', [
      { ...baseRow, declinedVoiceFrom: [ids['Book One']] },
      { ...baseRow, id: 'someone_else', voiceId: 'v_other', voiceUuid: 'u_other' },
    ]);
    writeRows('Book Three', [{ ...baseRow, ...linkTo('Book Two', 'someone_else') }]);
    expect((await design('Book Two')).status).toBe(200);
    expect(readRow('Book Two').voiceUuid).not.toBe('u_shared');
    expect(readRow('Book Three').voiceUuid).toBe('u_shared');
    expect(book1Intact()).toBe(true);
  });

  it('a bookId-less link (manual Assign) is not a follower: it stays on u_shared', async () => {
    seedChain();
    writeRows('Book Three', [{ ...baseRow, matchedFrom: { bookTitle: 'Book Two', confidence: 1 } }]);
    expect((await design('Book Two')).status).toBe(200);
    expect(readRow('Book Two').voiceUuid).not.toBe('u_shared');
    expect(readRow('Book Three').voiceUuid).toBe('u_shared');
    expect(book1Intact()).toBe(true);
  });

  /* Owner decision (PR #4097 review pass 1, (a)): the design-time separation
     refuses like a decline while a book that may be in the chain cannot be read,
     instead of separating Book Two and leaving Book Three behind on u_shared. */
  it('an unreadable follower cast refuses the fork by name: nothing moves and Book One is safe', async () => {
    seedChain();
    writeFileSync(castPath('Book Three'), '{"characters":[{"id":');
    const res = await design('Book Two');
    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/: the book ".+" could not be read/);
    expect(readRow('Book Two').voiceUuid).toBe('u_shared');
    expect(readFileSync(castPath('Book Three'), 'utf8')).toBe('{"characters":[{"id":');
    expect(book1Intact()).toBe(true);
  });

  it('a follower that stopped following between the scan and the locked write fails the fork; the retry leaves it put', async () => {
    seedChain();
    beforeCopy.fn = () => writeRows('Book Three', [{ ...baseRow }]); // link dropped mid-fork
    const res = await design('Book Two');
    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/try again\.$/);
    expect(readRow('Book Two').voiceUuid).toBe('u_shared');
    expect(book1Intact()).toBe(true);
    expect((await design('Book Two')).status).toBe(200);
    expect(readRow('Book Two').voiceUuid).not.toBe('u_shared');
    expect(readRow('Book Three').voiceUuid).toBe('u_shared');
    expect(readRow('Book Three').matchedFrom).toBeUndefined();
    expect(book1Intact()).toBe(true);
  });

  it('a new base voice makes the qwen variants of a follower stale too (#6867: they came along with the old one)', async () => {
    seedChain();
    writeFileSync(join(qwenDir(), 'qwen-u_shared__angry.pt'), Buffer.from('ONE-ANGRY'));
    const withVariant = (extra: Record<string, unknown>) => ({
      ...baseRow,
      ...extra,
      overrideTtsVoices: {
        qwen: { name: 'qwen-u_shared', variants: { angry: { name: 'qwen-u_shared__angry' } } },
      },
    });
    writeRows('Book Two', [withVariant({ declinedVoiceFrom: [ids['Book One']] })]);
    writeRows('Book Three', [withVariant(linkTo('Book Two'))]);
    expect((await design('Book Two')).status).toBe(200);
    const { dropStaleVariants } = await import('../workspace/variant-base-rev.js');
    for (const t of ['Book Two', 'Book Three'] as const) {
      const [now] = await dropStaleVariants([readRow(t)]);
      expect(now.overrideTtsVoices.qwen.variants, t).toBeUndefined();
    }
    expect(readFileSync(join(qwenDir(), 'qwen-u_shared__angry.pt')).equals(Buffer.from('ONE-ANGRY'))).toBe(true);
  });

  it('only followers hold u_shared with Book One gone: no fork, the shared pair is redesigned together', async () => {
    seedChain();
    writeRows('Book One', [{ ...baseRow, voiceUuid: 'u_something_else' }]);
    expect((await design('Book Two')).status).toBe(200);
    expect(landedVoiceIds).toEqual(['qwen-u_shared']);
    expect(readRow('Book Two').voiceUuid).toBe('u_shared');
    expect(readRow('Book Three').voiceUuid).toBe('u_shared');
  });
  it('a book that STARTED following between the scan and the locked write fails the fork (pass 3), never written outside the lock set', async () => {
    seedChain();
    writeBook('Book Four', [{ ...baseRow }]); // holds u_shared, follows nobody yet
    beforeCopy.fn = () => writeRows('Book Four', [{ ...baseRow, ...linkTo('Book Two') }]);
    expect((await design('Book Two')).status).toBe(500);
    expect(readRow('Book Two').voiceUuid).toBe('u_shared');
    expect(readRow('Book Three').voiceUuid).toBe('u_shared');
    expect(readRow('Book Four').voiceUuid).toBe('u_shared');
    expect(book1Intact()).toBe(true);
  });

  it('the fork holds the FOLLOWER’s cast lock too: nothing is stamped while another writer holds it', async () => {
    seedChain();
    let pending: Promise<unknown> | undefined;
    const { withCastLock } = await import('../workspace/cast-lock.js'); // lazy: paths.js binds WORKSPACE_DIR on load
    await withCastLock(bookDir('Book Three'), async () => {
      pending = design('Book Two').then((r) => r);
      await new Promise((r) => setTimeout(r, 400));
      /* the fork got as far as the copies, but cannot enter the locked write */
      expect(readRow('Book Two').voiceUuid).toBe('u_shared');
      expect(readRow('Book Three').voiceUuid).toBe('u_shared');
    });
    expect((await pending as { status: number }).status).toBe(200);
    expect(readRow('Book Three').voiceUuid).toBe(readRow('Book Two').voiceUuid);
    expect(readRow('Book Two').voiceUuid).not.toBe('u_shared');
  });

  it('a failed write to the follower aborts the fork before anything is stamped, with no stray copies', async () => {
    seedChain();
    failWriteIn.text = 'Book Three';
    const res = await design('Book Two');
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain('Book Three'); // path-free
    expect(readRow('Book Two').voiceUuid).toBe('u_shared');
    expect(readRow('Book Three').voiceUuid).toBe('u_shared');
    expect(readdirSync(qwenDir()).filter((f) => f.endsWith('.pt'))).toEqual(['qwen-u_shared.pt']);
    expect(book1Intact()).toBe(true);
  });

  it('a failed write to Book Two AFTER the follower moved rolls the follower back and removes the copies; the retry forks the pair together (pass-2 F)', async () => {
    seedChain();
    failWriteIn.text = 'Book Two';
    const res = await design('Book Two');
    expect(res.status).toBe(500);
    expect(readRow('Book Three').voiceUuid).toBe('u_shared');
    expect(readRow('Book Two').voiceUuid).toBe('u_shared');
    expect(readdirSync(qwenDir()).filter((f) => f.endsWith('.pt'))).toEqual(['qwen-u_shared.pt']);
    expect(book1Intact()).toBe(true);

    failWriteIn.text = null;
    expect((await design('Book Two')).status).toBe(200);
    const two = readRow('Book Two').voiceUuid;
    expect(two).not.toBe('u_shared');
    expect(readRow('Book Three').voiceUuid).toBe(two);
    expect(book1Intact()).toBe(true);
  });
  it('inside a follower book only the follower’s own voice moves: a same-voiceId sibling follows it, an unrelated voice sharing the uuid does not', async () => {
    seedChain();
    writeRows('Book Three', [
      { ...baseRow, ...linkTo('Book Two') },
      { ...baseRow, id: 'wren_b' },
      { ...baseRow, id: 'stranger', voiceId: 'v_other' },
    ]);
    expect((await design('Book Two')).status).toBe(200);
    const fresh = readRow('Book Two').voiceUuid;
    expect(rowsOf('Book Three').map((r) => r.voiceUuid)).toEqual([fresh, fresh, 'u_shared']);
  });
});

describe('#3992 — a row that vanishes mid-fork fails the request, it never falls back to the shared voice', () => {
  const vanish = () => {
    beforeCopy.fn = () => writeRows('Book Two', [{ ...baseRow, id: 'someone_else', voiceId: 'v_other', voiceUuid: 'u_other' }]);
  };
  const strays = () => readdirSync(qwenDir()).filter((f) => f !== 'qwen-u_shared.pt' && f !== 'qwen-u_shared.json');

  it('base design: 404, the sidecar is never asked, Book One’s bytes and the directory are untouched', async () => {
    seedChain();
    vanish();
    const res = await design('Book Two');
    expect(res.status).toBe(404);
    expect(requestedVoiceIds.every((k) => k.startsWith('qwen-staging-'))).toBe(true); // #4028: only a staged render, removed
    expect(book1Intact()).toBe(true);
    expect(strays()).toEqual([]);
  });

  it('a failed design evicts its staged render from the sidecar cache (#4031 final review)', async () => {
    seedChain();
    vanish();
    const res = await design('Book Two');
    expect(res.status).toBe(404);
    const evicted = fetchMock.mock.calls
      .filter(([u]) => String(u).endsWith('/qwen/evict-voice'))
      .map(([, init]) => JSON.parse((init as { body: string }).body).voiceId);
    expect(requestedVoiceIds.length).toBeGreaterThan(0);
    for (const staged of requestedVoiceIds) expect(evicted).toContain(staged);
  });

  it('emotion variant: 404 and nothing written under the earlier book’s name', async () => {
    seedChain();
    writeFileSync(join(qwenDir(), 'qwen-u_shared__angry.pt'), Buffer.from('ONE-ANGRY'));
    vanish();
    const res = await design('Book Two', { emotion: 'angry' });
    expect(res.status).toBe(404);
    expect(requestedVoiceIds.every((k) => k.startsWith('qwen-staging-'))).toBe(true); // #4028: only a staged render, removed
    expect(readFileSync(join(qwenDir(), 'qwen-u_shared__angry.pt')).equals(Buffer.from('ONE-ANGRY'))).toBe(true);
    expect(book1Intact()).toBe(true);
  });

  it('the legacy-key mint (a declined row with no uuid yet) fails the same way', async () => {
    seedChain();
    const slot = { qwen: { name: 'qwen-v_wren' } };
    const legacy = { ...baseRow, voiceUuid: undefined, overrideTtsVoices: slot };
    writeRows('Book One', [{ ...legacy }]);
    writeRows('Book Two', [{ ...legacy, declinedVoiceFrom: [ids['Book One']] }]);
    writeRows('Book Three', []);
    writeFileSync(join(qwenDir(), 'qwen-v_wren.pt'), ORIG_PT);
    vanish();
    const res = await design('Book Two');
    expect(res.status).toBe(404);
    expect(requestedVoiceIds.every((k) => k.startsWith('qwen-staging-'))).toBe(true); // #4028: only a staged render, removed
    expect(readFileSync(join(qwenDir(), 'qwen-v_wren.pt')).equals(ORIG_PT)).toBe(true);
  });

  it('ensureCharacterVoiceUuid rejects with CharacterGoneError rather than returning a uuid to fall back on', async () => {
    seedChain();
    vanish();
    const { ensureCharacterVoiceUuid, CharacterGoneError } = await import('./qwen-voice.js');
    await expect(ensureCharacterVoiceUuid(bookDir('Book Two'), 'wren')).rejects.toBeInstanceOf(CharacterGoneError);
    expect(strays()).toEqual([]);
  });

  it('ensureCharacterVoiceUuid on the legacy-key mint rejects with CharacterGoneError too', async () => {
    seedChain();
    const slot = { qwen: { name: 'qwen-v_wren' } };
    const legacy = { ...baseRow, voiceUuid: undefined, overrideTtsVoices: slot };
    writeRows('Book One', [{ ...legacy }]);
    writeRows('Book Two', [{ ...legacy, declinedVoiceFrom: [ids['Book One']] }]);
    writeFileSync(join(qwenDir(), 'qwen-v_wren.pt'), ORIG_PT);
    vanish();
    const { ensureCharacterVoiceUuid, CharacterGoneError } = await import('./qwen-voice.js');
    await expect(
      ensureCharacterVoiceUuid(bookDir('Book Two'), 'wren', { author: AUTHOR, series: SERIES }),
    ).rejects.toBeInstanceOf(CharacterGoneError);
    expect(strays()).toEqual(['qwen-v_wren.pt']); // only the seeded legacy file: the mint's copies were removed
  });

  it('requireDesignVoiceUuid: a missing uuid is "gone" for a base design and for a variant on a row that had one, but not for a variant on a row that never had one', async () => {
    const { requireDesignVoiceUuid, CharacterGoneError } = await import('./qwen-voice.js');
    const had = { id: 'wren', voiceUuid: 'u_shared' } as never;
    const never = { id: 'wren' } as never;
    expect(() => requireDesignVoiceUuid(never, false, undefined)).toThrow(CharacterGoneError);
    expect(() => requireDesignVoiceUuid(had, false, undefined)).toThrow(CharacterGoneError);
    expect(() => requireDesignVoiceUuid(had, true, undefined)).toThrow(CharacterGoneError);
    expect(requireDesignVoiceUuid(never, true, undefined)).toBeUndefined();
    expect(requireDesignVoiceUuid(had, true, 'u_new')).toBe('u_new');
    expect(requireDesignVoiceUuid(never, false, 'u_new')).toBe('u_new');
  });

  it('control: the row still there, the same request forks and answers 200', async () => {
    seedChain();
    expect((await design('Book Two')).status).toBe(200);
  });
});
