/* #5426 -- a library folder the voice scan cannot list hides the books inside it, so
   a write that depends on that scan is refused with the owner's retryable
   `409 { code: 'scan_blind' }` (fail closed on writes), not a 500 and not a silent
   separation. Driven through the real routes with a real workspace; only the one
   directory listing is made to fail (a passthrough `readdirSync`, since
   voice-uuid-fork.ts binds it at module load).
   - decline-voice-link: the lock-free plan's scan
   - link-prior's adopt: the scan under the locks (its lock-free plan swallows a failure) */

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';

/* The directory whose listing throws an EPERM, while set. */
const failListing = vi.hoisted(() => ({ path: null as string | null, fired: false }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const readdirSync = ((p: unknown, ...rest: unknown[]) => {
    if (failListing.path && String(p) === failListing.path) {
      failListing.fired = true;
      throw Object.assign(new Error('EPERM: injected listing failure, scandir'), { code: 'EPERM' });
    }
    return (actual.readdirSync as (...a: unknown[]) => unknown)(p, ...rest);
  }) as typeof actual.readdirSync;
  return { ...actual, readdirSync, default: { ...actual, readdirSync } };
});

const AUTHOR = 'Della Renwick';
const SERIES = 'The Hollow Tide';

let root: string;
let app: Express;
let oneId: string;
let twoId: string;
let SCAN_BLIND_MESSAGE: string;

const dirOf = (title: string) => join(root, 'books', AUTHOR, SERIES, title);
const castFile = (title: string) => join(dirOf(title), '.audiobook', 'cast.json');
const castBytes = (title: string) => readFileSync(castFile(title));
/* A folder under the library root that the scan reaches but cannot list. */
const hiddenAuthor = () => join(root, 'books', 'Other Author');

function writeBook(title: string, id: string, characters: object[]) {
  const dir = dirOf(title);
  mkdirSync(join(dir, '.audiobook'), { recursive: true });
  writeFileSync(
    join(dir, '.audiobook', 'state.json'),
    JSON.stringify({
      bookId: id,
      manuscriptId: `m_${id}`,
      title,
      author: AUTHOR,
      series: SERIES,
      seriesPosition: null,
      isStandalone: false,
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
}

const wren = (extra: Record<string, unknown> = {}) => ({
  id: 'wren',
  name: 'Wren',
  role: 'supporting',
  color: 'sky',
  voiceId: 'v_wren',
  voiceUuid: 'u_shared',
  ...extra,
});

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'audiobook-decline-scan-blind-'));
  process.env.WORKSPACE_DIR = root;
  const { castDeclineVoiceLinkRouter } = await import('./cast-decline-voice-link.js');
  const { castLinkPriorRouter } = await import('./cast-link-prior.js');
  const { makeBookId } = await import('../workspace/paths.js');
  ({ SCAN_BLIND_MESSAGE } = await import('../workspace/scan-blind.js'));
  oneId = makeBookId(AUTHOR, SERIES, 'Book One');
  twoId = makeBookId(AUTHOR, SERIES, 'Book Two');
  app = express();
  app.use(express.json());
  app.use('/api/books', castDeclineVoiceLinkRouter);
  app.use('/api/books', castLinkPriorRouter);
});

beforeEach(() => {
  failListing.path = null;
  failListing.fired = false;
  rmSync(join(root, 'books'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  rmSync(join(root, 'voices'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  mkdirSync(join(root, 'voices', 'qwen'), { recursive: true });
  writeBook('Book One', oneId, [wren()]);
  writeBook('Book Two', twoId, [
    wren({ voiceState: 'reused', matchedFrom: { bookId: oneId, characterId: 'wren', bookTitle: 'Book One', confidence: 1 } }),
  ]);
  mkdirSync(join(hiddenAuthor(), 'Hidden Series', 'Hidden Book'), { recursive: true });
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
});

const decline = () =>
  request(app).post(`/api/books/${twoId}/cast/wren/decline-voice-link`).send({ fromBookId: oneId });
const link = () =>
  request(app)
    .post(`/api/books/${twoId}/cast/link-prior`)
    .send({ sourceCharacterId: 'wren', targetBookId: oneId, targetCharacterId: 'wren' });

describe('an unlistable library folder refuses the write with a retryable 409 scan_blind', () => {
  it('decline: answers the 409, writes nothing, and a retry once the folder lists separates', async () => {
    const before = [castBytes('Book One'), castBytes('Book Two')];
    failListing.path = hiddenAuthor();
    const res = await decline();
    expect(failListing.fired).toBe(true);
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: SCAN_BLIND_MESSAGE, code: 'scan_blind' });
    expect(res.text).not.toContain(root);
    expect(castBytes('Book One').equals(before[0])).toBe(true);
    expect(castBytes('Book Two').equals(before[1])).toBe(true);

    failListing.path = null;
    const retry = await decline();
    expect(retry.status).toBe(200);
    expect(retry.body.separated).toBe(true);
  });

  it('link-prior adopt: answers the 409 from the scan under the locks and writes nothing', async () => {
    expect((await decline()).status).toBe(200);
    const before = [castBytes('Book One'), castBytes('Book Two')];
    failListing.path = hiddenAuthor();
    const res = await link();
    expect(failListing.fired).toBe(true);
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: SCAN_BLIND_MESSAGE, code: 'scan_blind' });
    expect(castBytes('Book One').equals(before[0])).toBe(true);
    expect(castBytes('Book Two').equals(before[1])).toBe(true);
  });

  it('a library whose every folder lists is not refused (control)', async () => {
    expect(resolve(hiddenAuthor())).toBeTruthy();
    expect(readdirSync(hiddenAuthor())).toEqual(['Hidden Series']);
    expect((await decline()).status).toBe(200);
  });
});
