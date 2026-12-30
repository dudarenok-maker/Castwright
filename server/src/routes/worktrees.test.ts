/* #3702 / #4508 -- the dev worktrees route keeps absolute paths out of its 500 bodies.
   Both failures are driven with their REAL producers: git's own stderr from a real
   failing `git` child, and a real node fs error (EISDIR) from the route's own readFileSync. */

import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as net from 'node:net';
import express, { type Express } from 'express';
import request from 'supertest';

const spawnSyncMock = vi.fn();
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawnSync: (...a: unknown[]) => spawnSyncMock(...a) };
});

let app: Express;
let scratch: string;

beforeAll(async () => {
  const { worktreesRouter } = await import('./worktrees.js');
  app = express();
  app.use('/api', worktreesRouter);
});

beforeEach(() => {
  spawnSyncMock.mockReset();
  scratch = mkdtempSync(join(tmpdir(), 'worktrees-route-test-'));
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  vi.restoreAllMocks();
});

describe('worktrees route -- path-free 500 bodies', () => {
  it('a real non-zero git exit: its stderr (which names an absolute path) is scrubbed', async () => {
    const { spawnSync: realSpawnSync } = await vi.importActual<typeof import('node:child_process')>(
      'node:child_process',
    );
    const missing = join(scratch, 'not-a-repo');
    spawnSyncMock.mockImplementation(() =>
      realSpawnSync('git', ['-C', missing, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' }),
    );

    const res = await request(app).get('/api/worktrees');

    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/^git worktree list failed: /);
    expect(res.body.error).not.toContain('not-a-repo');
    expect(res.body.error).not.toContain(scratch);
    expect(res.body.error).not.toMatch(/[A-Za-z]:[/\\]/);
  });

  it('a multi-line stderr keeps the lines after the path, with no absolute path', async () => {
    const { spawnSync: realSpawnSync } = await vi.importActual<typeof import('node:child_process')>(
      'node:child_process',
    );
    const script =
      "console.error('fatal: not a git repository: ' + process.argv[1]); console.error('hint: run git init first'); process.exit(128)";
    spawnSyncMock.mockImplementation(() =>
      realSpawnSync(process.execPath, ['-e', script, join(scratch, 'not-a-repo')], { encoding: 'utf8' }),
    );

    const res = await request(app).get('/api/worktrees');

    expect(res.status).toBe(500);
    expect(res.body.error).toContain('hint: run git init first');
    expect(res.body.error).not.toContain('not-a-repo');
    expect(res.body.error).not.toMatch(/[A-Za-z]:[/\\]/);
  });

  it('a real spawn failure (git binary missing): names the failure, not null, and no absolute path', async () => {
    const { spawnSync: realSpawnSync } = await vi.importActual<typeof import('node:child_process')>(
      'node:child_process',
    );
    const missingGit = join(scratch, 'no-such-git');
    spawnSyncMock.mockImplementation(() => realSpawnSync(missingGit, ['worktree', 'list'], { encoding: 'utf8' }));

    const res = await request(app).get('/api/worktrees');

    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/^git worktree list failed: /);
    expect(res.body.error).toContain('spawnSync');
    expect(res.body.error).not.toContain('null');
    expect(res.body.error).not.toContain('no-such-git');
    expect(res.body.error).not.toContain(scratch);
    expect(res.body.error).not.toMatch(/[A-Za-z]:[/\\]/);
  });

  it('a real node fs error while reading a worktree .env.local answers the curated fs sentence', async () => {
    const { FS_FAILURE_REQUEST_ERROR } = await import('../workspace/file-lock.js');
    const tree = join(scratch, 'tree');
    mkdirSync(join(tree, '.env.local'), { recursive: true }); // a directory: readFileSync -> EISDIR
    spawnSyncMock.mockReturnValue({
      status: 0,
      stdout: `worktree ${tree}
HEAD abc123
branch refs/heads/x
`,
      stderr: '',
    });

    const res = await request(app).get('/api/worktrees');

    expect(res.status).toBe(500);
    expect(res.body.error).toBe(FS_FAILURE_REQUEST_ERROR);
  });
});

/* #6509 -- a held-up process runs the probe's overdue timer before it reads the network. */
describe('worktrees route -- port probe on a held-up process', () => {
  it('still reports a listening port when the event loop is blocked past the time limit', async () => {
    const { probePort } = await import('./worktrees.js');
    const server = net.createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as net.AddressInfo;
      const answers: boolean[] = [];
      for (let round = 0; round < 4; round += 1) {
        // Start from setImmediate so the timer is the next thing the loop reaches.
        await new Promise((r) => setImmediate(r));
        const answer = probePort(port);
        await new Promise((r) => process.nextTick(r)); // the connect is sent before the hold
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 700);
        answers.push(await answer);
      }
      expect(answers).toEqual(Array(4).fill(true));
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});

describe('worktrees route -- port probe time limit', () => {
  it('gives up on a connection that never answers', async () => {
    const { probePort } = await import('./worktrees.js');
    const connect = vi.spyOn(net.Socket.prototype, 'connect').mockImplementation(function (this: net.Socket) {
      return this; // never connects
    });
    let guard: NodeJS.Timeout | undefined;
    try {
      const noAnswer = new Promise((r) => (guard = setTimeout(r, 5000, 'no answer')));
      expect(await Promise.race([probePort(1), noAnswer])).toBe(false);
    } finally {
      clearTimeout(guard);
      connect.mockRestore();
    }
  });
});
