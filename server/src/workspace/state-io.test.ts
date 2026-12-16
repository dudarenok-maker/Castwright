/* writeJsonAtomic / renameWithRetry — the rename-retry surface that
   absorbs OneDrive / AV / indexer race conditions on Windows. The
   2026-05-15 ENOENT crash on library-cast-override prompted adding ENOENT
   to the retry list; this file pins that contract. */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, stat, readdir, writeFile, open, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/* Mock fs/promises so we can intercept `rename` while leaving every
   other call (mkdir, writeFile, unlink) pointing at the real impl. The
   intercept is a module-scoped swap so each test can install its own
   failure pattern via setRenameImpl(). */
let renameImpl: ((src: string, dest: string) => Promise<void>) | null = null;
let readFileHook: ((path: string, run: () => Promise<unknown>) => Promise<unknown>) | null = null;
/* tmp files written with flush: true (fsync'd) — see the fsync test below. */
const syncedTmp: string[] = [];
const reopenedTmp: string[] = [];

vi.mock('node:fs/promises', async () => {
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  return {
    ...actual,
    readFile: ((...args: Parameters<typeof actual.readFile>) => {
      const run = () => actual.readFile(...args) as Promise<unknown>;
      return readFileHook ? readFileHook(String(args[0]), run) : run();
    }) as typeof actual.readFile,
    /* Default: pass-through. Tests override via setRenameImpl(). */
    rename: (src: string, dest: string): Promise<void> => (renameImpl ?? actual.rename)(src, dest),
    /* The write goes through ONE handle: `writeFile` with `flush: true` fsyncs
       before it closes (#3625 pass 4: the old reopen-and-sync added an
       unretried EBUSY point on Windows). Record which tmp files asked for it. */
    writeFile: ((...args: Parameters<typeof actual.writeFile>) => {
      const opts = args[2];
      if (String(args[0]).includes('.tmp-') && typeof opts === 'object' && opts?.flush === true) {
        syncedTmp.push(String(args[0]));
      }
      return actual.writeFile(...args);
    }) as typeof actual.writeFile,
    /* Any open() of a tmp file means a second handle was taken. */
    open: (async (...args: Parameters<typeof actual.open>) => {
      if (String(args[0]).includes('.tmp-')) reopenedTmp.push(String(args[0]));
      return actual.open(...args);
    }) as typeof actual.open,
  };
});

function setRenameImpl(fn: ((src: string, dest: string) => Promise<void>) | null): void {
  renameImpl = fn;
}

/* Import AFTER vi.mock so state-io.ts picks up the mocked rename. */
const {
  writeJsonAtomic,
  readJson,
  readJsonWithRecovery,
  hasWriteInFlightMarker,
  MISSING_WAIT_MS,
  setMissingWaitMsForTests,
} = await import('./state-io.js');
const { jitteredDelayMs, RENAME_RETRY_DELAYS_MS } = await import('./atomic-rename.js');

let workdir: string;

beforeEach(async () => {
  workdir = await mkdtemp(join(tmpdir(), 'state-io-test-'));
});

afterEach(async () => {
  setRenameImpl(null);
  readFileHook = null;
  setMissingWaitMsForTests(null);
  vi.useRealTimers();
  await rm(workdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('writeJsonAtomic happy path', () => {
  it('writes JSON to the target path with stable 2-space indent', async () => {
    const target = join(workdir, 'state.json');
    await writeJsonAtomic(target, { hello: 'world', nested: { value: 1 } });
    const onDisk = await readFile(target, 'utf8');
    /* Two-space indent matches what every other .audiobook/*.json author
       in the codebase emits. Drifting on this would generate noisy diffs
       when state files round-trip through Node + manual edits. */
    expect(onDisk).toBe('{\n  "hello": "world",\n  "nested": {\n    "value": 1\n  }\n}');
  });

  it('overwrites an existing file in place', async () => {
    const target = join(workdir, 'state.json');
    await writeJsonAtomic(target, { v: 1 });
    await writeJsonAtomic(target, { v: 2 });
    const onDisk = JSON.parse(await readFile(target, 'utf8'));
    expect(onDisk).toEqual({ v: 2 });
  });

  it('survives concurrent writes to the same target without ENOENT on rename', async () => {
    /* Plan 88 regression — Phase 0 and Phase 1 of the pipelined analyzer
       both save to `${manuscriptId}.json` from inside the same tick. The
       previous temp-file naming (`${path}.tmp-${pid}-${Date.now()}`)
       collided on millisecond-equal Date.now() values: both calls picked
       the same temp path, one renamed it away, the other's rename then
       failed with ENOENT. The unique-suffix temp names defend against
       that race. CI Linux saw it consistently; Windows mostly hid the
       race behind slower fs latency. Fire many parallel writes and
       assert all complete + the final on-disk file is one of the
       payloads (last-writer-wins is acceptable; ANY rename failure is
       not). */
    const target = join(workdir, 'state.json');
    const N = 20;
    const writes = Array.from({ length: N }, (_, i) =>
      writeJsonAtomic(target, { writer: i }),
    );
    await Promise.all(writes);

    /* Every promise resolved — no ENOENT escape. */
    const final = JSON.parse(await readFile(target, 'utf8')) as { writer: number };
    expect(final).toHaveProperty('writer');
    expect(typeof final.writer).toBe('number');
    expect(final.writer).toBeGreaterThanOrEqual(0);
    expect(final.writer).toBeLessThan(N);

    /* Every tmp dropping is reaped. */
    const droppings = (await readdir(workdir)).filter((n) => n.includes('.tmp-'));
    expect(droppings).toEqual([]);
  });
});

describe('renameWithRetry transient-error handling', () => {
  async function exerciseTransient(code: 'EPERM' | 'EBUSY' | 'ENOENT'): Promise<void> {
    const target = join(workdir, 'state.json');
    let attempts = 0;
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    setRenameImpl(async (src: string, dest: string) => {
      attempts++;
      if (attempts <= 2) {
        throw Object.assign(new Error(`${code}: simulated`), { code });
      }
      return actual.rename(src, dest);
    });

    await writeJsonAtomic(target, { ok: true });

    expect(attempts).toBeGreaterThan(1);
    const onDisk = JSON.parse(await readFile(target, 'utf8'));
    expect(onDisk).toEqual({ ok: true });
  }

  it('retries past EPERM (AV / indexer brief lock)', async () => {
    await exerciseTransient('EPERM');
  });

  it('retries past EBUSY (file handle still held)', async () => {
    await exerciseTransient('EBUSY');
  });

  it('retries past ENOENT (OneDrive moved the tmp file mid-rename)', async () => {
    /* This is the case the 2026-05-15 library-cast-override crash hit.
       OneDrive briefly pulls the just-created tmp file into its sync
       staging area; the rename arrives during that move and sees the
       src as missing. Treat it like the other transient codes. */
    await exerciseTransient('ENOENT');
  });

  it('survives 5 consecutive transient EPERM failures (extended budget #915)', async () => {
    /* #915 — 20-way same-target contention on a loaded Windows CI runner
       exhausted the prior 4-delay (~800ms) budget. The tail was extended to
       5 delays (6 attempts total), so a writer that loses the rename race up
       to 5 times in a row still lands. This fails on the pre-#915 budget
       (only 5 attempts → all 5 throw → surfaces EPERM) and passes after. */
    const target = join(workdir, 'state.json');
    let attempts = 0;
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    setRenameImpl(async (src: string, dest: string) => {
      attempts++;
      if (attempts <= 5) throw Object.assign(new Error('EPERM: simulated'), { code: 'EPERM' });
      return actual.rename(src, dest);
    });

    await writeJsonAtomic(target, { ok: true });

    expect(attempts).toBe(6);
    expect(JSON.parse(await readFile(target, 'utf8'))).toEqual({ ok: true });
  });

  it('does NOT retry past EROFS (read-only filesystem) — surfaces immediately', async () => {
    /* Plan 79 widened the retry list to cover EACCES + EIO because Drive
       for Desktop surfaces those transiently during cache flushes. EROFS
       (write to a genuinely read-only mount) is the unchanged
       "stop pretending, this won't work" code — keep the no-retry
       guarantee asserted via that code so the contract stays explicit. */
    const target = join(workdir, 'state.json');
    let attempts = 0;
    setRenameImpl(async () => {
      attempts++;
      throw Object.assign(new Error('EROFS: read-only file system'), { code: 'EROFS' });
    });

    await expect(writeJsonAtomic(target, { ok: true })).rejects.toThrow(/EROFS/);
    /* Exactly one attempt — non-transient errors must NOT spam retries
       and waste the full retry budget on backoff before failing. */
    expect(attempts).toBe(1);
  });

  it('cleans up the tmp file when all retries are exhausted', async () => {
    const target = join(workdir, 'state.json');
    setRenameImpl(async () => {
      throw Object.assign(new Error('EPERM: always'), { code: 'EPERM' });
    });

    await expect(writeJsonAtomic(target, { ok: true })).rejects.toThrow(/EPERM/);

    /* The tmp file should be gone — leaking .tmp-<pid>-<ts> droppings
       across crashed writes pollutes .audiobook/ over time. */
    const droppings = (await readdir(workdir)).filter((n) => n.includes('.tmp-'));
    expect(droppings).toEqual([]);

    /* And the target was never created (no partial state). */
    await expect(stat(target)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('writeJsonAtomic with rotating backups (opt-in)', () => {
  it('skips rotation on the first write (no existing file to rotate)', async () => {
    const target = join(workdir, 'state.json');
    await writeJsonAtomic(target, { v: 1 }, { rotate: { keep: 3 } });

    const names = (await readdir(workdir)).sort();
    /* Only the target file exists — no .bak.1 yet, no .tmp droppings. */
    expect(names).toEqual(['state.json']);
  });

  it('shifts existing file -> .bak.1 on the second write', async () => {
    const target = join(workdir, 'state.json');
    await writeJsonAtomic(target, { v: 1 }, { rotate: { keep: 3 } });
    await writeJsonAtomic(target, { v: 2 }, { rotate: { keep: 3 } });

    expect(JSON.parse(await readFile(target, 'utf8'))).toEqual({ v: 2 });
    expect(JSON.parse(await readFile(`${target}.bak.1`, 'utf8'))).toEqual({ v: 1 });
    /* No bak.2/.bak.3 yet — only one prior write to shift. */
    const names = (await readdir(workdir)).filter((n) => n.startsWith('state.json'));
    expect(names.sort()).toEqual(['state.json', 'state.json.bak.1']);
  });

  it('keeps the newest N versions and drops the oldest on rotation past the keep limit', async () => {
    const target = join(workdir, 'state.json');
    /* Five sequential writes -> only target + bak.1 + bak.2 + bak.3 survive
       (keep=3). The bak.4/bak.5 slots that would otherwise materialise
       must NOT be on disk — the rotation drops what walks off the end. */
    for (let v = 1; v <= 5; v += 1) {
      await writeJsonAtomic(target, { v }, { rotate: { keep: 3 } });
    }

    expect(JSON.parse(await readFile(target, 'utf8'))).toEqual({ v: 5 });
    expect(JSON.parse(await readFile(`${target}.bak.1`, 'utf8'))).toEqual({ v: 4 });
    expect(JSON.parse(await readFile(`${target}.bak.2`, 'utf8'))).toEqual({ v: 3 });
    expect(JSON.parse(await readFile(`${target}.bak.3`, 'utf8'))).toEqual({ v: 2 });

    const names = (await readdir(workdir)).filter((n) => n.startsWith('state.json')).sort();
    expect(names).toEqual([
      'state.json',
      'state.json.bak.1',
      'state.json.bak.2',
      'state.json.bak.3',
    ]);
  });

  it('fsyncs the tmp file before the rename (the header contract)', async () => {
    syncedTmp.length = 0;
    reopenedTmp.length = 0;
    await writeJsonAtomic(join(workdir, 'state.json'), { v: 1 });
    expect(syncedTmp).toHaveLength(1);
    /* One handle: no second open of the tmp file (an unretried EBUSY point). */
    expect(reopenedTmp).toEqual([]);
  });

  /* #3625 pass 4: the rename-in fails AFTER main was moved to `.bak.1`. The
     restore puts the previous state back so a reader never finds the book
     without its main file. Disabling the restore turns this red. */
  it('restores main from .bak.1 when the rename-in fails after the rotation', async () => {
    const target = join(workdir, 'state.json');
    await writeJsonAtomic(target, { v: 1 }, { rotate: { keep: 3 } });
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    setRenameImpl(async (src: string, dest: string) => {
      if (String(src).includes('.tmp-')) {
        throw Object.assign(new Error('EROFS: simulated'), { code: 'EROFS' });
      }
      return actual.rename(src, dest);
    });

    await expect(writeJsonAtomic(target, { v: 2 }, { rotate: { keep: 3 } })).rejects.toThrow(/EROFS/);

    expect(JSON.parse(await readFile(target, 'utf8'))).toEqual({ v: 1 });
    expect((await readdir(workdir)).filter((n) => n.includes('.tmp-'))).toEqual([]);
  });

  it('logs when the .bak.1 restore itself fails (main stays absent, the backup stays)', async () => {
    const target = join(workdir, 'state.json');
    await writeJsonAtomic(target, { v: 1 }, { rotate: { keep: 3 } });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    setRenameImpl(async (src: string, dest: string) => {
      if (String(src).includes('.tmp-') || String(dest) === target) {
        throw Object.assign(new Error('EROFS: simulated'), { code: 'EROFS' });
      }
      return actual.rename(src, dest);
    });

    await expect(writeJsonAtomic(target, { v: 2 }, { rotate: { keep: 3 } })).rejects.toThrow(/EROFS/);

    await expect(stat(target)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(JSON.parse(await readFile(`${target}.bak.1`, 'utf8'))).toEqual({ v: 1 });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('restoring'));
    warn.mockRestore();
  });

  it('writes while another handle holds main open for write (no copy of a locked file, #3625 review)', async () => {
    const target = join(workdir, 'state.json');
    await writeJsonAtomic(target, { v: 1 }, { rotate: { keep: 3 } });
    /* A read-write handle on main is what an antivirus / indexer scan looks
       like to Windows: CopyFile of a file another handle holds for write fails
       with EBUSY/EPERM, a rename-away does not (Node opens with
       FILE_SHARE_DELETE). The write must go through and keep the old bytes. */
    const held = await open(target, 'r+');
    try {
      await writeJsonAtomic(target, { v: 2 }, { rotate: { keep: 3 } });
    } finally {
      await held.close();
    }
    expect(JSON.parse(await readFile(target, 'utf8'))).toEqual({ v: 2 });
    expect(JSON.parse(await readFile(`${target}.bak.1`, 'utf8'))).toEqual({ v: 1 });
  });

  /* #3700's intent re-expressed on the rename-away order (#3625 pass 3): main
     IS briefly absent between the two renames, but a recovering reader
     (`recoverMissing`, which state.json reads always set) must still find a
     document at every rename, and it must be a real one: the old state or the
     new one, never null. */
  it('a recovering reader always finds a document during a rotated write (#3700 intent)', async () => {
    const target = join(workdir, 'state.json');
    await writeJsonAtomic(target, { v: 1 }, { rotate: { keep: 3 } });
    await writeJsonAtomic(target, { v: 2 }, { rotate: { keep: 3 } });

    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    /* A read started INSIDE a held rename would (correctly) wait for that rename
       to finish, so start it un-awaited and settle it after the rename lands. */
    const seenAtRename: unknown[] = [];
    const pending: Promise<unknown>[] = [];
    setRenameImpl(async (src: string, dest: string) => {
      pending.push(readJsonWithRecovery(target, { keep: 3, recoverMissing: true }));
      await actual.rename(src, dest);
      pending.push(readJsonWithRecovery(target, { keep: 3, recoverMissing: true }));
    });
    await writeJsonAtomic(target, { v: 3 }, { rotate: { keep: 3 } });
    seenAtRename.push(...(await Promise.all(pending)));

    expect(seenAtRename.length).toBeGreaterThan(0);
    for (const seen of seenAtRename) expect([{ v: 2 }, { v: 3 }]).toContainEqual(seen);
    expect(JSON.parse(await readFile(target, 'utf8'))).toEqual({ v: 3 });
    expect(JSON.parse(await readFile(`${target}.bak.1`, 'utf8'))).toEqual({ v: 2 });
    expect(JSON.parse(await readFile(`${target}.bak.2`, 'utf8'))).toEqual({ v: 1 });
  });

  /* A lock-free reader that lands in the absent window must wait for the live
     write to finish and serve the NEW document, not the pre-write .bak.1 with a
     false "was missing" warning (seen on-box 2026-11-10 during a scan's lazy
     chapter-uuid mint). */
  it('a recovering reader waits out a live rotating write instead of serving .bak.1', async () => {
    const target = join(workdir, 'state.json');
    await writeJsonAtomic(target, { v: 1 }, { rotate: { keep: 3 } });
    await writeJsonAtomic(target, { v: 2 }, { rotate: { keep: 3 } });
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    setRenameImpl(async (src: string, dest: string) => {
      if (dest === target) await gate;
      return actual.rename(src, dest);
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const write = writeJsonAtomic(target, { v: 3 }, { rotate: { keep: 3 } });
    while (existsSync(target)) await new Promise((r) => setTimeout(r, 2));
    const read = readJsonWithRecovery(target, { keep: 3, recoverMissing: true });
    await new Promise((r) => setTimeout(r, 40));
    release();
    await write;
    expect(await read).toEqual({ v: 3 });
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('was missing'));
    warn.mockRestore();
  });

  it('a stranded main with no live marker still recovers .bak.1 with the warning', async () => {
    const target = join(workdir, 'state.json');
    await writeJsonAtomic(target, { v: 1 }, { rotate: { keep: 3 } });
    await writeJsonAtomic(target, { v: 2 }, { rotate: { keep: 3 } });
    await rm(target);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await readJsonWithRecovery(target, { keep: 3, recoverMissing: true })).toEqual({ v: 1 });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('was missing'));
    warn.mockRestore();
  });

  /* A writer in ANOTHER process can finish (rename-in, marker removed) between
     the reader's ENOENT and its marker check. Main is back then: serve it. */
  it('a writer finishing between the ENOENT and the marker check is not read as a strand', async () => {
    const target = join(workdir, 'state.json');
    await writeJsonAtomic(target, { v: 1 }, { rotate: { keep: 3 } });
    await writeJsonAtomic(target, { v: 2 }, { rotate: { keep: 3 } });
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    const marker = `${target}.writing-999999-1`;
    await actual.rename(target, `${target}.bak.1`);
    await writeFile(`${target}.tmp-x`, JSON.stringify({ v: 3 }));
    await writeFile(marker, '');
    let hooked = false;
    readFileHook = async (p, run) => {
      if (p !== target || hooked) return run();
      hooked = true;
      try {
        return await run();
      } finally {
        await actual.rename(`${target}.tmp-x`, target);
        await actual.unlink(marker);
      }
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await readJsonWithRecovery(target, { keep: 3, recoverMissing: true })).toEqual({ v: 3 });
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('was missing'));
    warn.mockRestore();
  });

  it("the wait bound covers renameWithRetry's worst case, and a rename-in near it is waited out", async () => {
    const worst = RENAME_RETRY_DELAYS_MS.reduce((a, d) => a + 2 * d, 0);
    expect(MISSING_WAIT_MS).toBeGreaterThan(worst);
    expect(MISSING_WAIT_MS).toBe(worst + 500);

    const target = join(workdir, 'state.json');
    await writeJsonAtomic(target, { v: 1 }, { rotate: { keep: 3 } });
    await writeJsonAtomic(target, { v: 2 }, { rotate: { keep: 3 } });
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    const marker = `${target}.writing-999999-1`;
    await actual.rename(target, `${target}.bak.1`);
    await writeFile(`${target}.tmp-x`, JSON.stringify({ v: 3 }));
    await writeFile(marker, '');
    const realSetTimeout = globalThis.setTimeout;
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let result: unknown;
    let done = false;
    void readJsonWithRecovery(target, { keep: 3, recoverMissing: true }).then((v) => {
      result = v;
      done = true;
    });
    /* Real fs I/O completes on real time: give it a real millisecond per step. */
    const settle = () => new Promise<void>((r) => realSetTimeout(r, 1));
    for (let t = 0; t < worst - 100 && !done; t += 8) {
      await vi.advanceTimersByTimeAsync(8);
      await settle();
    }
    expect(done).toBe(false);
    await actual.rename(`${target}.tmp-x`, target);
    await actual.unlink(marker);
    for (let i = 0; i < 50 && !done; i += 1) {
      await vi.advanceTimersByTimeAsync(8);
      await settle();
    }
    expect(result).toEqual({ v: 3 });
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('was missing'));
    warn.mockRestore();
  });

  it('a foreign marker that already timed out costs one wait, not one per read', async () => {
    setMissingWaitMsForTests(150);
    const targets: string[] = [];
    for (const n of [1, 2, 3]) {
      const dir = join(workdir, `book${n}`);
      await mkdir(dir, { recursive: true });
      const target = join(dir, 'state.json');
      await writeJsonAtomic(target, { v: 1 }, { rotate: { keep: 3 } });
      await writeJsonAtomic(target, { v: 2 }, { rotate: { keep: 3 } });
      await rm(target);
      await writeFile(`${target}.writing-999999-1`, '');
      targets.push(target);
    }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const walk = async (): Promise<number> => {
      const t0 = Date.now();
      for (const t of targets) {
        expect(await readJsonWithRecovery(t, { keep: 3, recoverMissing: true })).toEqual({ v: 1 });
      }
      return Date.now() - t0;
    };
    expect(await walk()).toBeGreaterThanOrEqual(3 * 140);
    expect(await walk()).toBeLessThan(100);
    warn.mockRestore();
  });

  /* The timed-out memory is per MARKER, not per file: a later write to the same
     file (a new marker) must still be waited for. */
  it('a later live write to the same file is still waited for after an earlier marker timed out', async () => {
    setMissingWaitMsForTests(300);
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    const target = join(workdir, 'state.json');
    await writeJsonAtomic(target, { v: 1 }, { rotate: { keep: 3 } });
    await writeJsonAtomic(target, { v: 2 }, { rotate: { keep: 3 } });
    await rm(target);
    await writeFile(`${target}.writing-999999-1`, ''); // stranded, stays on disk (younger than 30 s)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await readJsonWithRecovery(target, { keep: 3, recoverMissing: true })).toEqual({ v: 1 });
    await writeFile(target, JSON.stringify({ v: 2 })); // healed
    const m2 = `${target}.writing-999999-2`;
    await writeFile(m2, '');
    await rm(`${target}.bak.1`, { force: true });
    await actual.rename(target, `${target}.bak.1`);
    await writeFile(`${target}.tmp-y`, JSON.stringify({ v: 3 }));
    setTimeout(() => {
      void actual.rename(`${target}.tmp-y`, target).then(() => actual.unlink(m2));
    }, 80);
    warn.mockClear();
    expect(await readJsonWithRecovery(target, { keep: 3, recoverMissing: true })).toEqual({ v: 3 });
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('was missing'));
    warn.mockRestore();
  });

  it('a stale foreign marker does not make the reader wait', async () => {
    const target = join(workdir, 'state.json');
    await writeJsonAtomic(target, { v: 1 }, { rotate: { keep: 3 } });
    await writeJsonAtomic(target, { v: 2 }, { rotate: { keep: 3 } });
    await rm(target);
    const marker = `${target}.writing-999999-1`;
    await writeFile(marker, '');
    const old = new Date(Date.now() - 60_000);
    await utimes(marker, old, old);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const t0 = Date.now();
    expect(await readJsonWithRecovery(target, { keep: 3, recoverMissing: true })).toEqual({ v: 1 });
    expect(Date.now() - t0).toBeLessThan(500);
    warn.mockRestore();
  });

  /* #3625 delta review 3 (M8): the marker exists to cover the moment main is
     RENAMED AWAY, so it must already be on disk at that rename, not only at the
     rename-in. */
  it('the write-in-flight marker is on disk when main is renamed to .bak.1', async () => {
    const target = join(workdir, 'state.json');
    await writeJsonAtomic(target, { v: 1 }, { rotate: { keep: 3 } });
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    const markerAtRenameAway: boolean[] = [];
    setRenameImpl(async (src: string, dest: string) => {
      if (src === target) markerAtRenameAway.push(hasWriteInFlightMarker(target));
      return actual.rename(src, dest);
    });
    await writeJsonAtomic(target, { v: 2 }, { rotate: { keep: 3 } });
    expect(markerAtRenameAway).toEqual([true]);
  });

  /* M7: a successful write removes its marker (a leftover turns every later
     deliberate delete into a recovery). */
  it('a successful rotating write leaves no write-in-flight marker behind', async () => {
    const target = join(workdir, 'state.json');
    await writeJsonAtomic(target, { v: 1 }, { rotate: { keep: 3 } });
    await writeJsonAtomic(target, { v: 2 }, { rotate: { keep: 3 } });
    expect((await readdir(workdir)).filter((n) => n.includes('.writing-'))).toEqual([]);
    expect(hasWriteInFlightMarker(target)).toBe(false);
  });

  it('rotation is opt-in: no { rotate } option means no backup is created', async () => {
    const target = join(workdir, 'state.json');
    /* Cast/manuscript/revisions writers stay on the single-file shape so the
       opt-out is the SAME writeJsonAtomic call site they have today. */
    await writeJsonAtomic(target, { v: 1 });
    await writeJsonAtomic(target, { v: 2 });

    const names = (await readdir(workdir)).filter((n) => n.startsWith('state.json')).sort();
    expect(names).toEqual(['state.json']);
  });

  /* #3625 review 2: the in-flight marker is what distinguishes a STRANDED rotation
     (main absent because a write died between its renames) from a deliberate
     delete. It exists across the whole rename-away..rename-in window. */
  it('leaves a write-in-flight marker across the rotation gap and removes it on success', async () => {
    const target = join(workdir, 'state.json');
    await writeJsonAtomic(target, { v: 1 }, { rotate: { keep: 3 } });
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    let duringGap: { main: boolean; marker: boolean } | null = null;
    setRenameImpl(async (src: string, dest: string) => {
      if (String(src).includes('.tmp-')) {
        const { existsSync } = await import('node:fs');
        duringGap = { main: existsSync(target), marker: hasWriteInFlightMarker(target) };
      }
      return actual.rename(src, dest);
    });

    await writeJsonAtomic(target, { v: 2 }, { rotate: { keep: 3 } });

    expect(duringGap).toEqual({ main: false, marker: true });
    expect(hasWriteInFlightMarker(target)).toBe(false);
    expect((await readdir(workdir)).filter((n) => n.includes('.writing-'))).toEqual([]);
  });

  it('drops the marker when the rename-in fails but the restore puts main back', async () => {
    const target = join(workdir, 'state.json');
    await writeJsonAtomic(target, { v: 1 }, { rotate: { keep: 3 } });
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    setRenameImpl(async (src: string, dest: string) => {
      if (String(src).includes('.tmp-')) throw Object.assign(new Error('EROFS: simulated'), { code: 'EROFS' });
      return actual.rename(src, dest);
    });
    await expect(writeJsonAtomic(target, { v: 2 }, { rotate: { keep: 3 } })).rejects.toThrow(/EROFS/);
    expect(hasWriteInFlightMarker(target)).toBe(false);
  });

  it('keeps the marker when the restore itself fails (main stays absent: evidence of a stranded file)', async () => {
    const target = join(workdir, 'state.json');
    await writeJsonAtomic(target, { v: 1 }, { rotate: { keep: 3 } });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    setRenameImpl(async (src: string, dest: string) => {
      if (String(src).includes('.tmp-') || String(dest) === target) {
        throw Object.assign(new Error('EROFS: simulated'), { code: 'EROFS' });
      }
      return actual.rename(src, dest);
    });
    await expect(writeJsonAtomic(target, { v: 2 }, { rotate: { keep: 3 } })).rejects.toThrow(/EROFS/);
    expect(hasWriteInFlightMarker(target)).toBe(true);
    warn.mockRestore();
  });

  it('a non-rotating write never creates a marker', async () => {
    const target = join(workdir, 'cast.json');
    await writeJsonAtomic(target, { v: 1 });
    await writeJsonAtomic(target, { v: 2 });
    expect(hasWriteInFlightMarker(target)).toBe(false);
  });
});

describe('readJsonWithRecovery — fallback to .bak.N on corrupt JSON', () => {
  it('returns the value when the main file is healthy (no warning, no fallback)', async () => {
    const target = join(workdir, 'state.json');
    await writeJsonAtomic(target, { v: 1 }, { rotate: { keep: 3 } });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const value = await readJsonWithRecovery<{ v: number }>(target, { keep: 3 });

    expect(value).toEqual({ v: 1 });
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('returns null when the main file is absent (no recovery — same as readJson)', async () => {
    const target = join(workdir, 'state.json');
    const value = await readJsonWithRecovery<{ v: number }>(target, { keep: 3 });
    expect(value).toBeNull();
  });

  it('falls back to .bak.1 when the main file is unparseable + logs a single warning', async () => {
    const target = join(workdir, 'state.json');
    await writeJsonAtomic(target, { v: 1 }, { rotate: { keep: 3 } });
    await writeJsonAtomic(target, { v: 2 }, { rotate: { keep: 3 } });
    /* Corrupt the main file post-write — simulates a half-flushed write
       or a OneDrive sync that left a torn payload. */
    await writeFile(target, '{ not valid json', 'utf8');

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const value = await readJsonWithRecovery<{ v: number }>(target, { keep: 3 });

    expect(value).toEqual({ v: 1 }); // .bak.1 holds the v1 write (v2 went into target)
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(/recovered from .*state\.json\.bak\.1/);
    warn.mockRestore();
  });

  it('falls back further to .bak.2 when both main AND .bak.1 are unparseable', async () => {
    const target = join(workdir, 'state.json');
    await writeJsonAtomic(target, { v: 1 }, { rotate: { keep: 3 } });
    await writeJsonAtomic(target, { v: 2 }, { rotate: { keep: 3 } });
    await writeJsonAtomic(target, { v: 3 }, { rotate: { keep: 3 } });
    await writeFile(target, '{ broken', 'utf8');
    await writeFile(`${target}.bak.1`, 'also broken', 'utf8');

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const value = await readJsonWithRecovery<{ v: number }>(target, { keep: 3 });

    expect(value).toEqual({ v: 1 }); // .bak.2 holds the v1 write
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(/recovered from .*state\.json\.bak\.2/);
    warn.mockRestore();
  });

  it('re-throws the original parse error when every backup is also unreadable', async () => {
    const target = join(workdir, 'state.json');
    await writeJsonAtomic(target, { v: 1 }, { rotate: { keep: 3 } });
    await writeJsonAtomic(target, { v: 2 }, { rotate: { keep: 3 } });
    await writeFile(target, '{ broken', 'utf8');
    await writeFile(`${target}.bak.1`, '{ also broken', 'utf8');

    /* No further backups exist (only one prior write to .bak.1). The
       recovery walker must surface the ORIGINAL main-file error so the
       caller's diagnostics text matches what they'd see without
       recovery — not the bak.1 parse error. Both are JSON.parse
       errors with V8's "Expected property name" wording; the assertion
       only needs to confirm a JSON parse error bubbles out (no silent
       null when nothing was recoverable). */
    await expect(readJsonWithRecovery<{ v: number }>(target, { keep: 3 })).rejects.toThrow(
      /json|expected|unexpected/i,
    );
  });

  /* #3625 review 2 (5): only a PARSE failure on a backup is corruption. A transient
     error (EBUSY stood in for by EISDIR) on the newest backup must surface, not
     silently serve the older .bak.2 as if it were the latest. */
  it('recoverMissing rethrows a non-parse error on a backup instead of serving an older one', async () => {
    const target = join(workdir, 'state.json');
    await mkdir(`${target}.bak.1`); // reading a directory: EISDIR, not a SyntaxError
    await writeFile(`${target}.bak.2`, JSON.stringify({ v: 'older' }), 'utf8');
    await expect(readJsonWithRecovery(target, { keep: 3, recoverMissing: true })).rejects.toMatchObject({
      code: 'EISDIR',
    });
  });

  it('recoverMissing still skips a torn (unparseable) backup for an older parseable one', async () => {
    const target = join(workdir, 'state.json');
    await writeFile(`${target}.bak.1`, '{ torn', 'utf8');
    await writeFile(`${target}.bak.2`, JSON.stringify({ v: 'older' }), 'utf8');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await readJsonWithRecovery(target, { keep: 3, recoverMissing: true })).toEqual({ v: 'older' });
    warn.mockRestore();
  });

  it('readJson parses a normal (non-BOM) JSON file correctly', async () => {
    /* Degradation net: if the BOM-check were broken (e.g. startsWith('')
       always true), this normal file read would fail because the first
       character '{' would be chopped off. This test catches regressions
       where the BOM logic corrupts non-BOM files. */
    const target = join(workdir, 'state.json');
    await writeJsonAtomic(target, { v: 42, status: 'ok' });

    const value = await readJson<{ v: number; status: string }>(target);

    expect(value).toEqual({ v: 42, status: 'ok' });
  });

  it('readJson parses a BOM-prefixed JSON file and returns the object', async () => {
    /* Node does NOT strip a UTF-8 BOM (U+FEFF, bytes EF BB BF) when
       reading with 'utf8' encoding. A file with a leading BOM causes
       JSON.parse to reject it as invalid. This test asserts that readJson
       strips the BOM before parsing. */
    const target = join(workdir, 'state.json');
    const bomContent = '\ufeff' + '{"v": 1, "name": "test"}';
    await writeFile(target, bomContent, 'utf8');

    const value = await readJson<{ v: number; name: string }>(target);

    expect(value).toEqual({ v: 1, name: 'test' });
  });

  it('readJsonWithRecovery parses a BOM-prefixed MAIN file and does NOT fall back to backup', async () => {
    /* A BOM on the main file should be stripped before parsing; recovery
       must NOT kick in. Write a different object to .bak.1 and assert the
       returned value comes from the main file, not the backup. This proves
       the recovery path was not taken. */
    const target = join(workdir, 'state.json');
    const bomContent = '\ufeff' + '{"v": 99, "source": "main"}';
    await writeFile(target, bomContent, 'utf8');
    await writeFile(`${target}.bak.1`, JSON.stringify({ v: 1, source: 'backup' }), 'utf8');

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const value = await readJsonWithRecovery<{ v: number; source: string }>(target, { keep: 3 });

    expect(value).toEqual({ v: 99, source: 'main' });
    /* No fallback should have occurred. */
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('readJsonWithRecovery parses a BOM-prefixed BACKUP file when the main file is corrupt (#2365 N2)', async () => {
    /* The BOM strip inside the recovery loop's OWN readFile (state-io.ts,
       the `try { const raw = await readFile(backupPath, 'utf8'); ... }`
       block) is a separate strip from the one on the main-file read above —
       it has to run again because this is a second, independent read of a
       different file. A BOM'd backup is not exotic: it's the same
       Notepad/PowerShell hand-edit as the main-file case, applied to the
       exact file a user is told to look at when recovering. Mirrors the
       existing ".bak.1 fallback" test above, but with a BOM on the backup
       instead of plain JSON. */
    const target = join(workdir, 'state.json');
    await writeFile(target, '{ not valid json', 'utf8');
    const bomBackup = '\ufeff' + '{"v": 1, "source": "backup"}';
    await writeFile(`${target}.bak.1`, bomBackup, 'utf8');

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const value = await readJsonWithRecovery<{ v: number; source: string }>(target, { keep: 3 });

    expect(value).toEqual({ v: 1, source: 'backup' });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(/recovered from .*state\.json\.bak\.1/);
    warn.mockRestore();
  });
});

describe('jitteredDelayMs (#915 thundering-herd decorrelation)', () => {
  it('returns the base delay when rand() is 0 (lower bound)', () => {
    expect(jitteredDelayMs(200, () => 0)).toBe(200);
  });

  it('adds up to ~100% jitter as rand() approaches 1 (upper bound)', () => {
    expect(jitteredDelayMs(200, () => 0.5)).toBe(300);
    /* floor(0.999 * 200) = 199 → 399, strictly below 2× so the bound is [base, 2*base). */
    expect(jitteredDelayMs(200, () => 0.999)).toBe(399);
  });

  it('decorrelates equal base delays — two writers on the same schedule get different waits', () => {
    /* The whole point: concurrent retriers must NOT wake in lockstep. Same
       base, different rand() draws → different sleeps → no re-collision. */
    const a = jitteredDelayMs(500, () => 0.1);
    const b = jitteredDelayMs(500, () => 0.8);
    expect(a).not.toBe(b);
    for (const d of [a, b]) {
      expect(d).toBeGreaterThanOrEqual(500);
      expect(d).toBeLessThan(1000);
    }
  });
})
