/* Integration tests for the export router. Scaffolds a synthetic
   workspace with a complete (or deliberately-incomplete) book, drives
   the route with supertest, polls the job to completion, then asserts
   the download endpoint streams the zip with the expected Content-Type. */

import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import {
  mkdtempSync,
  mkdirSync,
  readdirSync,
  rmSync,
  writeFileSync,
  existsSync,
  readFileSync,
  renameSync,
  statSync,
  copyFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';
import { failOpen, failRead } from '../test-utils/fail-open.js';
import { encodePcmToAudio } from '../tts/mp3.js';

const ffmpegPresent = (() => {
  try {
    return spawnSync('ffmpeg', ['-version'], { stdio: 'ignore', windowsHide: true }).status === 0;
  } catch {
    return false;
  }
})();
const describeIfFfmpeg = ffmpegPresent ? describe : describe.skip;

const AUTHOR = 'Test Author';
const SERIES = 'Standalones';
const TITLE = 'Bonus Story';
/* This file's own id: the analysis cache dir is shared across test files. */
const MANUSCRIPT_ID = 'mns_3507_export_route';

let workspaceRoot: string;
let bookDir: string;
let audioRoot: string;
let app: Express;
let bookId: string;
let resetJobs: () => void;
let awaitInFlightJobs: () => Promise<void>;

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-export-test-'));
  process.env.WORKSPACE_DIR = workspaceRoot;

  const [
    { exportRouter, _resetExportJobs, _awaitInFlightExportJobs },
    { exportLanRouter },
    { makeBookId },
    { _resetUserSettingsCache },
  ] = await Promise.all([
    import('./export.js'),
    import('./export-lan.js'),
    import('../workspace/paths.js'),
    import('../workspace/user-settings.js'),
  ]);
  bookId = makeBookId(AUTHOR, SERIES, TITLE);
  resetJobs = _resetExportJobs;
  awaitInFlightJobs = _awaitInFlightExportJobs;
  _resetUserSettingsCache();

  bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, TITLE);
  audioRoot = join(bookDir, 'audio');
  mkdirSync(audioRoot, { recursive: true });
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
        { id: 1, title: 'Chapter One', slug: '01-chapter-one' },
        { id: 2, title: 'Chapter Two', slug: '02-chapter-two' },
        { id: 3, title: 'Front matter', slug: '00-front-matter', excluded: true },
      ],
      coverGradient: ['#abc', '#def'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      narratorCredit: 'Jane Narrator',
      genre: 'Audiobook',
      publicationDate: '2025',
    }),
  );
  writeFileSync(join(bookDir, 'manuscript.txt'), 'placeholder');

  const mp3 = await encodePcmToAudio(Buffer.alloc(24_000 * 2 * 0.2), 24_000, { quality: 9 });
  writeFileSync(join(audioRoot, '01-chapter-one.mp3'), mp3);
  writeFileSync(join(audioRoot, '02-chapter-two.mp3'), mp3);

  app = express();
  app.use(express.json());
  app.use('/api/books', exportRouter);
  app.use('/api/export', exportLanRouter);
});

beforeEach(async () => {
  /* Drain (await) any job still in flight from the PREVIOUS test BEFORE
     resetting the table and rm'ing exportsDir below. A test that
     fires a job without awaiting it to completion (e.g. "returns the
     book's jobs newest-first") used to leave it running fire-and-forget
     right through this rmSync — a real race, not just a theoretical one:
     the staging dir it reads/writes lives under exportsDir. */
  await awaitInFlightJobs?.();
  resetJobs?.();
  /* Plan 79 — clear both the new and old staging dirs between tests so
     download checks hit a known artifact. The .audiobook/exports/<id>/
     path is gone in production but cleaning it keeps the suite robust
     to a future test scaffold that lands files there. */
  const exportsDir = join(bookDir, 'exports');
  const manifestsDir = join(bookDir, '.audiobook', 'export-manifests');
  const legacyExportsDir = join(bookDir, '.audiobook', 'exports');
  if (existsSync(exportsDir)) rmSync(exportsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  if (existsSync(manifestsDir)) rmSync(manifestsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  if (existsSync(legacyExportsDir)) rmSync(legacyExportsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

afterAll(async () => {
  /* #2078-shaped macOS cross-os.yml flake (run 31588267496): teardown used
     to rmSync the whole workspace root without waiting for the last
     test's fire-and-forget job to finish writing into it — fast Linux/
     Windows runners usually won the race, a loaded macOS runner sometimes
     didn't. Drain every in-flight job first so there's nothing left to
     race. */
  await awaitInFlightJobs?.();
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
});

/* Poll the MANIFEST ON DISK, not the in-memory `jobs` map — same fix as
   export-backstop.test.ts's waitForTerminal, and the same defect shape:
   runExportJob flips job.status to 'done'/'failed' in memory (which a GET
   reflects immediately) well before its own `finally` gets to `await
   writeJsonAtomic(...)`, so a caller that treats a terminal GET as proof
   the manifest is on disk can read stale/missing manifest state in that
   window. Proven with an artificial delay inserted before that
   writeJsonAtomic call: the in-memory-poll version of this helper failed
   deterministically ("different-format re-exports DO NOT revoke each
   other" — its second manifest existsSync check went false); this
   disk-polling version keeps passing with that same delay in place. */
async function waitForDone(
  exportId: string,
  timeoutMs = 5_000,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const manifestFile = join(bookDir, '.audiobook', 'export-manifests', `${exportId}.json`);
  let lastSeen = 'no manifest on disk';
  for (let i = 0; i < Math.ceil(timeoutMs / 100); i++) {
    if (existsSync(manifestFile)) {
      const manifest = JSON.parse(readFileSync(manifestFile, 'utf8')) as {
        status?: string;
        errorReason?: string;
      };
      lastSeen = `last manifest status '${manifest.status}'${
        manifest.errorReason ? `, errorReason: ${manifest.errorReason}` : ''
      }`;
      if (manifest.status === 'done' || manifest.status === 'failed') {
        const res = await request(app).get(`/api/books/${bookId}/exports/${exportId}`);
        return { status: res.status, body: res.body as Record<string, unknown> };
      }
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Export ${exportId} did not finish within ${timeoutMs} ms timeout (${lastSeen}).`);
}

describeIfFfmpeg('POST /api/books/:bookId/exports + GET status + download', () => {
  it('creates a job, finishes successfully, and streams the zip', async () => {
    const create = await request(app)
      .post(`/api/books/${bookId}/exports`)
      .send({ format: 'mp3-zip', destination: 'download' });
    expect(create.status).toBe(201);
    expect(create.body.status).toBe('in_progress');
    expect(create.body.format).toBe('mp3-zip');
    expect(create.body.filename).toMatch(/\.zip$/);

    const exportId = create.body.id as string;
    const { body: done } = await waitForDone(exportId, 45_000);
    expect(done.status).toBe('done');
    expect(done.downloadUrl).toMatch(/\/exports\/.+\/download$/);
    expect(typeof done.sizeBytes).toBe('number');
    expect(done.sizeBytes).toBeGreaterThan(0);

    const dl = await request(app).get(`/api/books/${bookId}/exports/${exportId}/download`);
    expect(dl.status).toBe(200);
    expect(dl.headers['content-type']).toMatch(/application\/zip/);
    expect(dl.headers['content-disposition']).toMatch(/attachment; filename=/);
    expect(dl.body.length ?? dl.text?.length ?? 0).toBeGreaterThan(0);
  }, 60_000);

  // #4537 / #2235 — the 45 s waitForDone window (and 60 s timeout) are deliberate: a real
  // ffmpeg M4B build starves past the 5 s default on a loaded box. Do not shrink them.
  it('creates an M4B job, finishes successfully, and streams audio/mp4', async () => {
    const create = await request(app)
      .post(`/api/books/${bookId}/exports`)
      .send({ format: 'm4b', destination: 'download' });
    expect(create.status).toBe(201);
    expect(create.body.format).toBe('m4b');
    expect(create.body.filename).toMatch(/\.m4b$/);

    const exportId = create.body.id as string;
    const { body: done } = await waitForDone(exportId, 45_000);
    expect(done.status).toBe('done');
    expect(done.format).toBe('m4b');
    expect(typeof done.sizeBytes).toBe('number');
    expect(done.sizeBytes).toBeGreaterThan(0);

    const dl = await request(app).get(`/api/books/${bookId}/exports/${exportId}/download`);
    expect(dl.status).toBe(200);
    expect(dl.headers['content-type']).toMatch(/audio\/mp4/);
    expect(dl.headers['content-disposition']).toMatch(/attachment; filename=/);
  }, 60_000);

  it('refuses with 409 export_incomplete when a chapter has no MP3', async () => {
    /* Delete chapter 2's MP3 to simulate a partially-generated book. */
    const ch2 = join(audioRoot, '02-chapter-two.mp3');
    rmSync(ch2);
    try {
      const res = await request(app)
        .post(`/api/books/${bookId}/exports`)
        .send({ format: 'mp3-zip', destination: 'download' });
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('export_incomplete');
      expect(res.body.missing).toContain('02-chapter-two');
    } finally {
      const mp3 = await encodePcmToAudio(Buffer.alloc(24_000 * 2 * 0.2), 24_000, { quality: 9 });
      writeFileSync(ch2, mp3);
    }
  });

  describe('a chapter with no narratable text (#3507)', () => {
    const ch1 = () => join(audioRoot, '01-chapter-one.mp3');
    const ch2 = () => join(audioRoot, '02-chapter-two.mp3');
    let takes: typeof import('../test-utils/analysis-takes.js');
    let mp3: Buffer;

    beforeAll(async () => {
      /* Imported late, like the router: WORKSPACE_DIR must be set first. */
      takes = await import('../test-utils/analysis-takes.js');
      mp3 = readFileSync(ch1());
    });

    afterEach(async () => {
      await awaitInFlightJobs();
      writeFileSync(ch1(), mp3);
      writeFileSync(ch2(), mp3);
      await takes.removeTakes(MANUSCRIPT_ID);
    });

    const post = () =>
      request(app)
        .post(`/api/books/${bookId}/exports`)
        .send({ format: 'mp3-zip', destination: 'download' });

    const finishedZip = async (exportId: string): Promise<string> => {
      const { body: done } = await waitForDone(exportId, 45_000);
      expect(done.status).toBe('done');
      return readFileSync(join(bookDir, 'exports', done.filename as string)).toString('latin1');
    };

    it('is left out when it has no audio, and the export succeeds with contiguous numbering', async () => {
      await takes.seedTakes(MANUSCRIPT_ID, { 1: 'empty', 2: 'words' });
      rmSync(ch1());

      const res = await post();
      expect(res.status).toBe(201);
      const zip = await finishedZip(res.body.id as string);
      expect(zip).toContain('01 - Chapter Two.mp3');
      expect(zip).not.toContain('Chapter One.mp3');
    }, 60_000);

    it.each([
      ['has words', { 1: 'words', 2: 'words' } as const, []],
      ['has a [] take and a failure record', { 1: 'words', 2: 'empty' } as const, [2]],
    ])('still refuses a chapter with no audio that %s', async (_label, seeded, failed) => {
      await takes.seedTakes(MANUSCRIPT_ID, seeded, failed);
      rmSync(ch2());

      const res = await post();
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('export_incomplete');
      expect(res.body.missing).toEqual(['02-chapter-two']);
    });

    it('is still exported when it has audio', async () => {
      await takes.seedTakes(MANUSCRIPT_ID, { 1: 'empty', 2: 'words' });

      const res = await post();
      expect(res.status).toBe(201);
      const zip = await finishedZip(res.body.id as string);
      expect(zip).toContain('01 - Chapter One.mp3');
      expect(zip).toContain('02 - Chapter Two.mp3');
    }, 60_000);

    it('refuses and writes no file when every chapter is no-text with no audio', async () => {
      await takes.seedTakes(MANUSCRIPT_ID, { 1: 'empty', 2: 'empty' });
      rmSync(ch1());
      rmSync(ch2());

      const res = await post();
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('export_incomplete');
      expect(res.body.missing).toEqual(['01-chapter-one', '02-chapter-two']);
      expect(existsSync(join(bookDir, 'exports'))).toBe(false);
    });
  });

  it('rejects unsupported format / destination', async () => {
    const fmt = await request(app)
      .post(`/api/books/${bookId}/exports`)
      .send({ format: 'opus', destination: 'download' });
    expect(fmt.status).toBe(400);
    expect(fmt.body.error).toBe('unsupported_format');

    const dest = await request(app)
      .post(`/api/books/${bookId}/exports`)
      .send({ format: 'mp3-zip', destination: 'email' });
    expect(dest.status).toBe(400);
    expect(dest.body.error).toBe('invalid_destination');
  });

  it('rejects sync-folder destination when exportSyncFolder is unset', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/exports`)
      .send({ format: 'mp3-zip', destination: 'sync-folder' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('sync_folder_unset');
  });

  it('rejects mp3-folder + download combo at create time (plan 34 B1)', async () => {
    /* mp3-folder artifacts live as a directory tree; the download
       endpoint serves single files. The route must refuse this combo
       BEFORE allocating an export id so the client gets a clear 400
       rather than a confused 409 on the download endpoint later. */
    const res = await request(app)
      .post(`/api/books/${bookId}/exports`)
      .send({ format: 'mp3-folder', destination: 'download' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_destination');
    expect(res.body.message).toMatch(/mp3-folder/);
    expect(res.body.message).toMatch(/sync-folder/);
  });

  it('404s an unknown export id', async () => {
    const res = await request(app).get(`/api/books/${bookId}/exports/exp_doesnotexist`);
    expect(res.status).toBe(404);
  });

  /* macOS cross-os.yml crash (run 31588267496): _resetExportJobs() only
     ever dropped the in-memory jobs/jobControllers bookkeeping — it never
     waited for a still-running runExportJob to actually stop touching
     disk. Teardown (afterAll's rmSync of the whole workspace, and every
     beforeEach's rmSync of exportsDir) could therefore race a job that
     was still mid-write, which is exactly what _awaitInFlightExportJobs
     now closes: it waits for each job's own promise (including its
     `finally`, where the manifest is written) to settle before returning
     — see that function's own doc comment for why it waits rather than
     also aborting.

     This test proves the SECOND half specifically: that awaiting really
     does wait for the job's own tail-end fs work, not just for
     job.status to flip. runExportJob flips job.status to 'done'/
     'cancelled' partway through its try block, then still has to await
     revokeStaleSameFormat AND write the manifest in `finally` — a drain
     that only watched job.status could return before that manifest
     write ever happens. Checking for the manifest file with NO extra
     wait/poll immediately after the awaiter resolves is a direct,
     deterministic proof that the whole job (not just its status) is
     done: it fires straight off a fresh POST, with nothing in between —
     the same "job created, teardown runs immediately after" shape the
     original race had. */
  it('awaiting in-flight jobs before teardown waits for the WHOLE job, not just its status flip', async () => {
    const create = await request(app)
      .post(`/api/books/${bookId}/exports`)
      .send({ format: 'm4b', destination: 'download' });
    expect(create.status).toBe(201);
    const exportId = create.body.id as string;

    await awaitInFlightJobs();

    const manifestPath = join(bookDir, '.audiobook', 'export-manifests', `${exportId}.json`);
    expect(existsSync(manifestPath)).toBe(true);

    const after = await request(app).get(`/api/books/${bookId}/exports/${exportId}`);
    expect(['done', 'failed', 'cancelled']).toContain(after.body.status);
  }, 60_000);

  it('DELETE cancels a running job and flips its status to cancelled', async () => {
    const create = await request(app)
      .post(`/api/books/${bookId}/exports`)
      .send({ format: 'm4b', destination: 'download' });
    expect(create.status).toBe(201);
    const exportId = create.body.id as string;

    /* Fire DELETE while the fire-and-forget build is still running. The
       m4b path probes durations + spawns ffmpeg; even on a 2-chapter
       fixture the SIGTERM lands well before completion. */
    const del = await request(app).delete(`/api/books/${bookId}/exports/${exportId}`);
    expect(del.status).toBe(204);

    /* DELETE answers without waiting for the build to unwind (it must not
       hold book-op through an unabortable build), so drain the job's own
       `finally` before looking at what it left on disk. */
    await awaitInFlightJobs();

    /* Subsequent GET reports cancelled: DELETE only answers `cancelling`, and
       the drain above waited for the job's own `finally`, which publishes the
       terminal status. */
    let final: Record<string, unknown> | null = null;
    for (let i = 0; i < 20; i++) {
      const res = await request(app).get(`/api/books/${bookId}/exports/${exportId}`);
      if (res.status === 200 && res.body.status === 'cancelled') {
        final = res.body;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(final).not.toBeNull();
    expect(final!.status).toBe('cancelled');
    expect(final!.errorReason).toMatch(/cancel/i);

    /* Plan 79 — partial artifact in <bookDir>/exports/ is unlinked.
       The exports dir itself stays (other completed exports live there);
       the per-format final-name artifact and any `.<filename>.partial-<id>`
       tmp are gone. */
    const exportsDir = join(bookDir, 'exports');
    const remaining = existsSync(exportsDir) ? readdirSync(exportsDir) : [];
    expect(remaining.filter((n: string) => n.includes(exportId))).toEqual([]);
  }, 15_000);

  /* #4223 — a zip builder registers every chapter in milliseconds and then
     only awaits its write stream, so a cancel landing after that point used
     to be invisible to it: the job resolved, was reported `done`, and the
     DELETE then unlinked the artifact the job had just renamed into place
     (status `done` in memory, `cancelled` in the manifest, no file). This
     cancels mid-pump (the partial file is already growing, so every chapter
     is registered) and asserts the in-memory status, the manifest and the
     artifact agree on `cancelled`. It also asserts DELETE does not wait for
     the build: the answer lands in a fraction of an uncancelled build's time
     and a same-book quick write fired alongside it is not parked behind it
     under book-op. */
  it('DELETE of a zip export cancelled after its chapters registered ends cancelled everywhere, without holding book-op', async () => {
    const slugs = ['01-chapter-one', '02-chapter-two'];
    const mp3s = slugs.map((s) => join(audioRoot, `${s}.mp3`));
    const parked = mp3s.map((p) => `${p}.parked`);
    const m4as = slugs.map((s) => join(audioRoot, `${s}.m4a`));
    mp3s.forEach((p, i) => renameSync(p, parked[i]));
    const big = Buffer.alloc(150 * 1024 * 1024);
    m4as.forEach((p) => writeFileSync(p, big));
    try {
      const t0 = Date.now();
      const control = await request(app)
        .post(`/api/books/${bookId}/exports`)
        .send({ format: 'aac-m4a-zip', destination: 'download' });
      expect(control.status).toBe(201);
      await waitForDone(control.body.id as string, 45_000);
      const buildMs = Date.now() - t0;
      /* The artifact name is flat per (book, format), so clear the control's
         artifact: the cancelled job's own must be the only thing checked. */
      rmSync(join(bookDir, 'exports'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

      const create = await request(app)
        .post(`/api/books/${bookId}/exports`)
        .send({ format: 'aac-m4a-zip', destination: 'download' });
      expect(create.status).toBe(201);
      const exportId = create.body.id as string;
      const filename = create.body.filename as string;
      const exportsDir = join(bookDir, 'exports');

      /* Wait until the pump is demonstrably running: the partial file is
         growing, so the chapters are registered and only the write remains. */
      const partialBytes = () =>
        existsSync(exportsDir)
          ? readdirSync(exportsDir)
              .filter((n) => n.includes(`.partial-${exportId}`))
              .reduce((a, n) => a + statSync(join(exportsDir, n)).size, 0)
          : 0;
      for (let i = 0; i < 400 && partialBytes() < 16 * 1024 * 1024; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(partialBytes()).toBeGreaterThanOrEqual(16 * 1024 * 1024);

      const t1 = Date.now();
      const [del, quick] = await Promise.all([
        request(app)
          .delete(`/api/books/${bookId}/exports/${exportId}`)
          .then((r) => ({ status: r.status, ms: Date.now() - t1 })),
        /* A same-book quick write taking book-op alongside the cancel. */
        request(app)
          .delete(`/api/books/${bookId}/exports/no-such-export`)
          .then((r) => ({ status: r.status, ms: Date.now() - t1 })),
      ]);
      expect(del.status).toBe(204);
      expect(quick.status).toBe(404);
      expect(del.ms).toBeLessThan(buildMs / 2);
      expect(quick.ms).toBeLessThan(buildMs / 2);

      await awaitInFlightJobs();
      /* The abort listener stops the build itself: without it the cancelled
         job keeps writing for the whole build. */
      expect(Date.now() - t1).toBeLessThan(buildMs / 2);

      const mem = await request(app).get(`/api/books/${bookId}/exports/${exportId}`);
      expect(mem.body.status).toBe('cancelled');
      expect(mem.body.downloadUrl).toBeNull();
      expect(mem.body.errorReason).toBe('Cancelled by user.');
      const manifest = JSON.parse(
        readFileSync(join(bookDir, '.audiobook', 'export-manifests', `${exportId}.json`), 'utf8'),
      ) as { status: string; downloadUrl: string | null; errorReason: string };
      expect(manifest.status).toBe('cancelled');
      expect(manifest.downloadUrl).toBeNull();
      expect(manifest.errorReason).toBe('Cancelled by user.');
      expect(existsSync(join(exportsDir, filename))).toBe(false);
      expect(readdirSync(exportsDir).filter((n) => n.includes(exportId))).toEqual([]);
    } finally {
      await awaitInFlightJobs();
      m4as.forEach((p) => rmSync(p, { force: true }));
      parked.forEach((p, i) => renameSync(p, mp3s[i]));
    }
  }, 60_000);

  it('DELETE is idempotent on already-terminal jobs', async () => {
    const create = await request(app)
      .post(`/api/books/${bookId}/exports`)
      .send({ format: 'mp3-zip', destination: 'download' });
    const exportId = create.body.id as string;
    await waitForDone(exportId, 45_000);

    const del = await request(app).delete(`/api/books/${bookId}/exports/${exportId}`);
    expect(del.status).toBe(204);

    /* Status stays 'done' — the cancel was a no-op. */
    const after = await request(app).get(`/api/books/${bookId}/exports/${exportId}`);
    expect(after.status).toBe(200);
    expect(after.body.status).toBe('done');
  }, 60_000);

  it('DELETE on an unknown export id 404s', async () => {
    const res = await request(app).delete(`/api/books/${bookId}/exports/exp_doesnotexist`);
    expect(res.status).toBe(404);
  });

  it('persists the manifest so a fresh server process can rehydrate the job', async () => {
    const create = await request(app)
      .post(`/api/books/${bookId}/exports`)
      .send({ format: 'mp3-zip', destination: 'download' });
    const exportId = create.body.id as string;
    await waitForDone(exportId, 45_000);

    /* Drop the in-memory table to simulate a server restart. The manifest
       on disk should let the next GET re-populate. */
    resetJobs();
    const res = await request(app).get(`/api/books/${bookId}/exports/${exportId}`);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('done');
    expect(res.body.id).toBe(exportId);
    /* Plan 79 — artifact lives in the visible <bookDir>/exports/ folder
       with a flat name (no exportId in the path); the manifest sits in
       the hidden .audiobook/export-manifests/<exportId>.json jail so the
       exports folder stays clean for the user. */
    const artifactPath = join(bookDir, 'exports', res.body.filename as string);
    expect(existsSync(artifactPath)).toBe(true);
    expect(statSync(artifactPath).size).toBeGreaterThan(0);
    const manifestPath = join(bookDir, '.audiobook', 'export-manifests', `${exportId}.json`);
    expect(existsSync(manifestPath)).toBe(true);
    void readFileSync;
  }, 60_000);

  /* Plan 79 — the user-visible artifact lives at <bookDir>/exports/<slug>.<ext>
     (flat, no exportId, no .audiobook/ jail). Same-format re-exports
     clobber the prior file (newest wins) AND revoke the older job's
     manifest so the queue rail stays de-duped to one row per format. */
  it('writes the artifact to the visible <bookDir>/exports folder (not .audiobook/)', async () => {
    const create = await request(app)
      .post(`/api/books/${bookId}/exports`)
      .send({ format: 'm4b', destination: 'download' });
    const exportId = create.body.id as string;
    const { body: done } = await waitForDone(exportId, 45_000);
    expect(done.status).toBe('done');

    const filename = done.filename as string;
    expect(filename).toMatch(/\.m4b$/);
    expect(filename).not.toContain(exportId); // no UUID in the visible name

    const visiblePath = join(bookDir, 'exports', filename);
    expect(existsSync(visiblePath)).toBe(true);

    /* Old layout MUST be empty (or absent) — no <bookDir>/.audiobook/exports/<id>/ */
    const legacyDir = join(bookDir, '.audiobook', 'exports');
    expect(existsSync(legacyDir)).toBe(false);
  }, 60_000);

  /* #2078 / #2084 — this test (and, per #2078, the unrelated "404s for an
     unknown book" test below in this same file) has twice been observed
     failing on its first attempt only under a contended full-suite run,
     clean every time in isolation (6/6 across both issues' reports). The
     404 test doesn't touch an export job at all, which rules out shared
     mutable fixture state (beforeEach already resets jobs + every export
     dir per test) — this is generic resource contention (CPU/ffmpeg/process
     starvation from other concurrently-running suites), the same class
     vitest.config.ts's maxForks tuning exists to absorb. The `done.status`
     assertions below fix THIS test: a future export failure now fails with
     an honest "expected done, got failed/timeout" instead of a misleading
     assertion about a manifest file. The 404 test's own fix (poll the
     assertion instead of trusting one shot under load) is at its call site
     below. */
  // #2235 — the 45 s waitForDone windows (and 120 s timeout) are deliberate: two real ffmpeg
  // mp3-zip builds starve past the 5 s default on a loaded box. Do not shrink them.
  it('revokes the older same-format manifest when a re-export of the same format finishes', async () => {
    const first = await request(app)
      .post(`/api/books/${bookId}/exports`)
      .send({ format: 'mp3-zip', destination: 'download' });
    const firstId = first.body.id as string;
    const { body: firstDone } = await waitForDone(firstId, 45_000);
    // #2084 — waitForDone treats 'failed' as terminal too, so without this
    // assertion a genuine export failure under contention (this is a
    // describeIfFfmpeg suite) presents as a confusing "expected false to be
    // true" about a manifest path instead of "the export failed".
    expect(firstDone.status, `first export ended '${firstDone.status}', errorReason: ${firstDone.errorReason}`).toBe('done');

    const second = await request(app)
      .post(`/api/books/${bookId}/exports`)
      .send({ format: 'mp3-zip', destination: 'download' });
    const secondId = second.body.id as string;
    const { body: secondDone } = await waitForDone(secondId, 45_000);
    expect(secondDone.status, `second export ended '${secondDone.status}', errorReason: ${secondDone.errorReason}`).toBe('done');

    /* First manifest is gone, second is present. */
    const firstManifest = join(bookDir, '.audiobook', 'export-manifests', `${firstId}.json`);
    const secondManifest = join(bookDir, '.audiobook', 'export-manifests', `${secondId}.json`);
    expect(existsSync(firstManifest)).toBe(false);
    expect(existsSync(secondManifest)).toBe(true);

    /* And the first job's GET now 404s — its row disappears from the queue. */
    const lookupFirst = await request(app).get(`/api/books/${bookId}/exports/${firstId}`);
    expect(lookupFirst.status).toBe(404);
  }, 120_000);

  it('different-format re-exports DO NOT revoke each other (one row per format)', async () => {
    const zip = await request(app)
      .post(`/api/books/${bookId}/exports`)
      .send({ format: 'mp3-zip', destination: 'download' });
    const zipId = zip.body.id as string;
    await waitForDone(zipId, 45_000);

    const m4b = await request(app)
      .post(`/api/books/${bookId}/exports`)
      .send({ format: 'm4b', destination: 'download' });
    const m4bId = m4b.body.id as string;
    await waitForDone(m4bId, 45_000);

    /* Both manifests survive. */
    expect(existsSync(join(bookDir, '.audiobook', 'export-manifests', `${zipId}.json`))).toBe(true);
    expect(existsSync(join(bookDir, '.audiobook', 'export-manifests', `${m4bId}.json`))).toBe(true);
  }, 120_000);

  it('rehydration drops manifests whose artifact has been deleted from the exports folder', async () => {
    const create = await request(app)
      .post(`/api/books/${bookId}/exports`)
      .send({ format: 'mp3-zip', destination: 'download' });
    const exportId = create.body.id as string;
    const { body: done } = await waitForDone(exportId, 45_000);
    expect(done.status).toBe('done');

    /* Simulate the user deleting the artifact from the exports folder. */
    const filename = done.filename as string;
    const visiblePath = join(bookDir, 'exports', filename);
    expect(existsSync(visiblePath)).toBe(true);
    rmSync(visiblePath);

    /* Simulate a server restart so rehydrate rescans manifests. */
    resetJobs();
    const lookup = await request(app).get(`/api/books/${bookId}/exports/${exportId}`);
    expect(lookup.status).toBe(404);
    /* Stale manifest was unlinked on the rehydrate scan. */
    const manifestPath = join(bookDir, '.audiobook', 'export-manifests', `${exportId}.json`);
    expect(existsSync(manifestPath)).toBe(false);
  }, 60_000);

  it('nests an mp3-folder sync-folder export under a sanitized author subfolder (fs-54)', async () => {
    const { writeUserSettings } = await import('../workspace/user-settings.js');
    const { sanitiseForZip } = await import('../export/build-mp3-zip.js');
    const syncRoot = mkdtempSync(join(tmpdir(), 'export-sync-author-'));
    try {
      await writeUserSettings({ exportSyncFolder: syncRoot });

      const create = await request(app)
        .post(`/api/books/${bookId}/exports`)
        .send({ format: 'mp3-folder', destination: 'sync-folder' });
      expect(create.status).toBe(201);

      const { body: done } = await waitForDone(create.body.id as string, 45_000);
      expect(done.status).toBe('done');

      const expectedDir = join(syncRoot, sanitiseForZip(AUTHOR), sanitiseForZip(TITLE));
      expect(done.syncPath).toBe(expectedDir);
      expect(existsSync(join(expectedDir, 'metadata.json'))).toBe(true);
    } finally {
      rmSync(syncRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      await writeUserSettings({ exportSyncFolder: null });
    }
  }, 60_000);

  it('nests a single-file (M4B) sync-folder export under a sanitized author subfolder (fs-54)', async () => {
    const { writeUserSettings } = await import('../workspace/user-settings.js');
    const { sanitiseForZip } = await import('../export/build-mp3-zip.js');
    const syncRoot = mkdtempSync(join(tmpdir(), 'export-sync-author-m4b-'));
    try {
      await writeUserSettings({ exportSyncFolder: syncRoot });

      const create = await request(app)
        .post(`/api/books/${bookId}/exports`)
        .send({ format: 'm4b', destination: 'sync-folder' });
      expect(create.status).toBe(201);

      const { body: done } = await waitForDone(create.body.id as string, 45_000);
      expect(done.status).toBe('done');

      const expectedPath = join(syncRoot, sanitiseForZip(AUTHOR), done.filename as string);
      expect(done.syncPath).toBe(expectedPath);
      expect(existsSync(expectedPath)).toBe(true);
    } finally {
      rmSync(syncRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      await writeUserSettings({ exportSyncFolder: null });
    }
  }, 60_000);
});

describeIfFfmpeg('captions export', () => {
  beforeAll(async () => {
    writeFileSync(
      join(bookDir, '.audiobook', 'manuscript-edits.json'),
      JSON.stringify({
        sentences: [
          { id: 1, chapterId: 1, characterId: 'narrator', text: 'Chapter one begins.' },
          { id: 1, chapterId: 2, characterId: 'narrator', text: 'Chapter two begins.' },
        ],
      }),
    );
    for (const [slug, chapterId] of [
      ['01-chapter-one', 1],
      ['02-chapter-two', 2],
    ] as const) {
      writeFileSync(
        join(audioRoot, `${slug}.segments.json`),
        JSON.stringify({
          bookId,
          chapterId,
          chapterTitle: chapterId === 1 ? 'Chapter One' : 'Chapter Two',
          durationSec: 1,
          sampleRate: 24000,
          modelKey: 'kokoro-v1',
          synthesizedAt: new Date().toISOString(),
          segments: [
            { groupIndex: 0, characterId: 'narrator', sentenceIds: [1], startSec: 0, endSec: 1 },
          ],
        }),
      );
    }
  });

  it('creates a whole-book sentence .srt export and streams it with the right MIME type', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/exports`)
      .send({
        format: 'captions',
        destination: 'download',
        captionFileFormat: 'srt',
        captionGranularity: 'sentence',
        captionScope: 'whole-book',
      });
    expect(res.status).toBe(201);
    const exportId = res.body.id as string;

    // #4537 — whole-book captions spawn ffprobe once per chapter, so the poll gets the same
    // widened 45 s window / 60 s timeout as the other ffmpeg-family sites.
    const { body: job } = await waitForDone(exportId, 45_000);
    expect(job.status).toBe('done');
    expect(job.filename).toMatch(/\.srt$/);

    const dl = await request(app).get(`/api/books/${bookId}/exports/${exportId}/download`);
    expect(dl.status).toBe(200);
    expect(dl.headers['content-type']).toContain('application/x-subrip');
    expect(dl.text).toContain('Chapter one begins.');
    expect(dl.text).toContain('Chapter two begins.');
  }, 60_000);

  it('creates a per-chapter line .vtt export as a downloadable zip', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/exports`)
      .send({
        format: 'captions',
        destination: 'download',
        captionFileFormat: 'vtt',
        captionGranularity: 'line',
        captionScope: 'per-chapter',
      });
    expect(res.status).toBe(201);
    const exportId = res.body.id as string;

    let job = res.body;
    for (let i = 0; i < 50 && job.status === 'in_progress'; i++) {
      await new Promise((r) => setTimeout(r, 50));
      job = (await request(app).get(`/api/books/${bookId}/exports/${exportId}`)).body;
    }
    expect(job.status).toBe('done');
    expect(job.filename).toMatch(/\.vtt\.zip$/);

    const dl = await request(app).get(`/api/books/${bookId}/exports/${exportId}/download`);
    expect(dl.status).toBe(200);
    expect(dl.headers['content-type']).toBe('application/zip');
  });

  it('rejects a captions request missing captionGranularity', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/exports`)
      .send({ format: 'captions', destination: 'download', captionFileFormat: 'srt', captionScope: 'whole-book' });
    expect(res.status).toBe(400);
  });

  it('persists a warning on the job once a sentence-mode build completes with unverifiable staleness', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/exports`)
      .send({
        format: 'captions',
        destination: 'download',
        captionFileFormat: 'srt',
        captionGranularity: 'sentence',
        captionScope: 'whole-book',
      });
    const { body: job } = await waitForDone(res.body.id as string, 45_000);
    expect(job.status).toBe('done');
    // The fixture's segments.json (this describe block's beforeAll) carries
    // no textHash — round-2-of-plan-review decision: that's surfaced as a
    // persisted job warning, not silently ignored.
    expect(job.warning).toMatch(/couldn\u0027t fully verify/);
  }, 60_000);

  it('does not revoke a sentence-mode export when a word-mode export of the same book completes', async () => {
    const first = await request(app)
      .post(`/api/books/${bookId}/exports`)
      .send({
        format: 'captions',
        destination: 'download',
        captionFileFormat: 'srt',
        captionGranularity: 'sentence',
        captionScope: 'whole-book',
      });
    const { body: firstJob } = await waitForDone(first.body.id as string, 45_000);
    expect(firstJob.status).toBe('done');

    // A different scope (per-chapter) is a different variant — must not
    // revoke the whole-book sentence job above.
    const second = await request(app)
      .post(`/api/books/${bookId}/exports`)
      .send({
        format: 'captions',
        destination: 'download',
        captionFileFormat: 'srt',
        captionGranularity: 'sentence',
        captionScope: 'per-chapter',
      });
    let secondJob = second.body;
    for (let i = 0; i < 50 && secondJob.status === 'in_progress'; i++) {
      await new Promise((r) => setTimeout(r, 50));
      secondJob = (await request(app).get(`/api/books/${bookId}/exports/${secondJob.id}`)).body;
    }
    expect(secondJob.status).toBe('done');

    const stillThere = await request(app).get(`/api/books/${bookId}/exports/${firstJob.id}`);
    expect(stillThere.status).toBe(200);
  }, 60_000);
});

describe('GET /api/books/:bookId/exports (list)', () => {
  it('returns the book\'s jobs newest-first', async () => {
    const first = await request(app)
      .post(`/api/books/${bookId}/exports`)
      .send({ format: 'mp3-zip', destination: 'download' })
      .expect(201);
    const second = await request(app)
      .post(`/api/books/${bookId}/exports`)
      .send({ format: 'm4b', destination: 'download' })
      .expect(201);
    const res = await request(app).get(`/api/books/${bookId}/exports`).expect(200);
    expect(Array.isArray(res.body)).toBe(true);
    const ids = res.body.map((j: { id: string }) => j.id);
    expect(ids).toContain(first.body.id);
    expect(ids).toContain(second.body.id);
    expect(ids.indexOf(second.body.id)).toBeLessThan(ids.indexOf(first.body.id)); // newest-first

    // Drain our own builds so the next test's beforeEach drain (capped by
    // hookTimeout) never inherits a starved M4B build (#4537).
    await awaitInFlightJobs();
  }, 60_000);

  it('404s for an unknown book', async () => {
    // #2078 — this request has no shared/leaked state to make it order-
    // dependent (a fresh isolated lookup every poll), so an intermittent
    // failure here is full-suite resource contention, not a logic bug.
    // Poll the same assertion instead of trusting one shot under load,
    // rather than widening a timeout or weakening what's checked.
    await expect
      .poll(async () => (await request(app).get('/api/books/does-not-exist/exports')).status, {
        timeout: 10_000,
      })
      .toBe(404);
  });
});

describe('GET /api/export/lan', () => {
  it('returns the listening port and only non-loopback IPv4 URLs', async () => {
    const res = await request(app).get(`/api/export/lan`);
    expect(res.status).toBe(200);
    expect(typeof res.body.port).toBe('number');
    expect(Array.isArray(res.body.urls)).toBe(true);
    for (const url of res.body.urls as string[]) {
      expect(url).toMatch(/^http:\/\//);
      expect(url).not.toContain('127.0.0.1');
      expect(url).not.toContain('169.254.');
    }
  });
});

describeIfFfmpeg('export download sendFile callback: client abort vs real failure (#5669)', () => {
  async function makeDoneExport(): Promise<string> {
    const create = await request(app)
      .post(`/api/books/${bookId}/exports`)
      .send({ format: 'mp3-zip', destination: 'download' });
    expect(create.status).toBe(201);
    const exportId = create.body.id as string;
    await waitForDone(exportId, 45_000);
    return exportId;
  }
  function stubSendFile(err: Error) {
    return vi
      .spyOn(express.response, 'sendFile')
      .mockImplementation(function (this: express.Response, _p: unknown, _o: unknown, cb?: (e?: Error) => void) {
        cb?.(err);
        if (!this.writableEnded) this.end();
      } as never);
  }
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('a client abort is not logged at error level and does not throw', async () => {
    const exportId = await makeDoneExport();
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const dbgSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
    stubSendFile(Object.assign(new Error('Request aborted'), { code: 'ECONNABORTED' }));
    const dl = await request(app).get(`/api/books/${bookId}/exports/${exportId}/download`);
    expect(errSpy).not.toHaveBeenCalled();
    expect(dl.status).toBe(200);
    expect(dbgSpy).toHaveBeenCalledTimes(1);
  }, 60_000);

  it('a real send failure still logs at error level with the same text', async () => {
    const exportId = await makeDoneExport();
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    stubSendFile(Object.assign(new Error('Not Found'), { status: 404 }));
    const dl = await request(app).get(`/api/books/${bookId}/exports/${exportId}/download`);
    expect(dl.status).toBe(404);
    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(String(errSpy.mock.calls[0][0])).toContain('[export] sendFile failed for');
    expect(errSpy.mock.calls[0][1]).toEqual({ status: 404 });
  }, 60_000);

  /* A real download whose artifact `fault` breaks as it is sent. */
  async function downloadBroken(fault: (artifact: string) => void) {
    const exportId = await makeDoneExport();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const sendFile = express.response.sendFile;
    vi.spyOn(express.response, 'sendFile').mockImplementation(function (
      this: express.Response,
      p: string,
      o: object,
      cb: (e?: Error) => void,
    ) {
      fault(p);
      return sendFile.call(this, p, o, cb);
    } as never);
    return request(app).get(`/api/books/${bookId}/exports/${exportId}/download`).timeout(5000);
  }

  it('a file deleted just before the send answers 404 "not found" (#6918)', async () => {
    const dl = await downloadBroken((p) => failOpen(p, 'ENOENT'));
    expect(dl.status).toBe(404);
    expect(dl.body).toEqual({ error: 'export_artifact_missing' });
  }, 60_000);

  it('a read that fails part-way closes the connection (#6918)', async () => {
    await expect(downloadBroken((p) => failRead(p))).rejects.toThrow(/aborted/);
  }, 60_000);

  it('a file that cannot be opened answers a complete 500 without the path (#6918)', async () => {
    const dl = await downloadBroken((p) => failOpen(p));
    expect(dl.status).toBe(500);
    expect(dl.headers['content-type']).toContain('application/json');
    expect(dl.headers['content-disposition']).toBeUndefined();
    expect(dl.body).toEqual({ error: 'Files could not be read or written right now. Try again.' });
  }, 60_000);
});

if (!ffmpegPresent) {
  console.warn('[export.test.ts] ffmpeg missing — skipping export integration tests.');
}

describeIfFfmpeg('the download name of an export (#7075)', () => {
  const statePath = (): string => join(bookDir, '.audiobook', 'state.json');
  let stateBefore: string;
  beforeAll(() => {
    stateBefore = readFileSync(statePath(), 'utf8');
    copyFileSync(join(audioRoot, '01-chapter-one.mp3'), join(audioRoot, '02-chapter-two.mp3'));
  });
  afterAll(() => writeFileSync(statePath(), stateBefore));

  async function header(title: string): Promise<string> {
    writeFileSync(statePath(), JSON.stringify({ ...JSON.parse(stateBefore), title }));
    const create = await request(app)
      .post(`/api/books/${bookId}/exports`)
      .send({ format: 'mp3-zip', destination: 'download' });
    expect(create.status).toBe(201);
    await waitForDone(create.body.id as string, 45_000);
    const dl = await request(app).get(
      `/api/books/${bookId}/exports/${create.body.id as string}/download`,
    );
    expect(dl.status).toBe(200);
    return dl.headers['content-disposition'] as string;
  }

  it('sends a Russian title in filename*, not percent escapes in filename', async () => {
    expect(await header('Ночной "дозор"; 🎉')).toBe(
      `attachment; filename="______-_____.zip"; filename*=UTF-8''${encodeURIComponent('ночной-дозор')}.zip`,
    );
  }, 60_000);

  it('leaves the header of an English title as it was', async () => {
    const title = (JSON.parse(stateBefore) as { title: string }).title;
    const { slug } = await import('../workspace/paths.js');
    expect(await header(title)).toBe(`attachment; filename="${slug(title)}.zip"`);
  }, 60_000);
});
