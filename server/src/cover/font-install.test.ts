/* #4013 (plan 302) — the CJK font downloader. A local HTTP server serves the
   bytes; nothing here touches the network. */

import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderDesignedCover } from './designed.js';
import { atMostEvery, ensureCoverFonts } from './font-install.js';
import {
  coverFontsDir,
  loadScriptFonts,
  setFontsPendingHandler,
  setFontSourcesForTest,
  type CjkManifest,
} from './fonts.js';

const here = dirname(fileURLToPath(import.meta.url));
const temp = () => mkdtempSync(join(tmpdir(), 'font-install-'));
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

type Handler = (res: ServerResponse) => void;
const send =
  (bytes: Buffer): Handler =>
  (res) =>
    void res.end(bytes);
const status =
  (code: number): Handler =>
  (res) => {
    res.statusCode = code;
    res.end();
  };

let server: Server;
let base: string;
let routes: Record<string, Handler>;
let requests: string[];

beforeEach(async () => {
  routes = {};
  requests = [];
  server = createServer((req, res) => {
    requests.push(req.url!);
    (routes[req.url!] ?? status(404))(res);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(async () => {
  setFontSourcesForTest({});
  setFontsPendingHandler(() => {});
  vi.useRealTimers();
  vi.restoreAllMocks();
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
});

/** A manifest whose primary URL is /primary/<file> and mirror /mirror/<file>. */
function manifestFor(files: Record<string, Buffer>): CjkManifest {
  return {
    fonts: Object.entries(files).map(([file, bytes]) => ({
      file,
      url: `${base}/primary/${file}`,
      mirrorUrl: `${base}/mirror/${file}`,
      size: bytes.length,
      sha256: sha256(bytes),
    })),
  };
}

const A = Buffer.from('first fixture font '.repeat(100));
const B = Buffer.from('second fixture font '.repeat(100));

describe('ensureCoverFonts', () => {
  it('downloads into an empty dir and verifies', async () => {
    const dir = join(temp(), 'not', 'there', 'yet');
    routes['/primary/a.otf'] = send(A);
    routes['/primary/b.otf'] = send(B);

    const result = await ensureCoverFonts({
      dir,
      manifest: manifestFor({ 'a.otf': A, 'b.otf': B }),
    });

    expect(result).toEqual({ installed: ['a.otf', 'b.otf'], skipped: [], failed: [] });
    expect(readFileSync(join(dir, 'a.otf'))).toEqual(A);
    expect(readFileSync(join(dir, 'b.otf'))).toEqual(B);
    expect(readdirSync(dir).sort()).toEqual(['a.otf', 'b.otf']);
  });

  it('skips files that are already correct, without a request', async () => {
    const dir = temp();
    writeFileSync(join(dir, 'a.otf'), A);

    const result = await ensureCoverFonts({ dir, manifest: manifestFor({ 'a.otf': A }) });

    expect(result).toEqual({ installed: [], skipped: ['a.otf'], failed: [] });
    expect(requests).toEqual([]);
  });

  it('a sha256 mismatch deletes the .part and reports failed', async () => {
    const dir = temp();
    const wrong = Buffer.from(A);
    wrong[0] ^= 1;
    routes['/primary/a.otf'] = send(wrong);
    routes['/mirror/a.otf'] = send(wrong);

    const result = await ensureCoverFonts({ dir, manifest: manifestFor({ 'a.otf': A }) });

    expect(result).toEqual({ installed: [], skipped: [], failed: ['a.otf'] });
    expect(readdirSync(dir)).toEqual([]);
  });

  it("leaves another process's .part alone", async () => {
    const dir = temp();
    writeFileSync(join(dir, 'a.otf.1.abc.part'), 'someone else');

    await ensureCoverFonts({ dir, manifest: manifestFor({ 'a.otf': A }) });

    expect(readdirSync(dir)).toEqual(['a.otf.1.abc.part']);
  });

  it('a stalled response fails after the stall timeout and leaves no partial file', async () => {
    const dir = temp();
    const stall: Handler = (res) => {
      res.writeHead(200);
      res.flushHeaders();
    };
    routes['/primary/a.otf'] = stall;
    routes['/mirror/a.otf'] = stall;

    const result = await ensureCoverFonts({
      dir,
      manifest: manifestFor({ 'a.otf': A }),
      stallMs: 200,
    });

    expect(result.failed).toEqual(['a.otf']);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('a slow response that keeps sending bytes past the timeout in total succeeds', async () => {
    const dir = temp();
    const step = Math.ceil(A.length / 12);
    routes['/primary/a.otf'] = (res) => {
      let at = 0;
      const next = () => {
        if (res.destroyed) return;
        res.write(A.subarray(at, at + step));
        at += step;
        if (at < A.length) setTimeout(next, 100);
        else res.end();
      };
      next();
    };

    /* About 1.1 s in total, with 100 ms between chunks. */
    const result = await ensureCoverFonts({
      dir,
      manifest: manifestFor({ 'a.otf': A }),
      stallMs: 600,
    });

    expect(result).toEqual({ installed: ['a.otf'], skipped: [], failed: [] });
  });

  it('falls back to the mirror when the primary answers 404', async () => {
    const dir = temp();
    routes['/mirror/a.otf'] = send(A);

    const result = await ensureCoverFonts({ dir, manifest: manifestFor({ 'a.otf': A }) });

    expect(result.installed).toEqual(['a.otf']);
    expect(requests).toEqual(['/primary/a.otf', '/mirror/a.otf']);
  });

  it('two concurrent calls in one process make one request per file', async () => {
    const dir = temp();
    routes['/primary/a.otf'] = send(A);
    routes['/primary/b.otf'] = send(B);
    const manifest = manifestFor({ 'a.otf': A, 'b.otf': B });

    const first = ensureCoverFonts({ dir, manifest });
    const second = ensureCoverFonts({ dir, manifest });

    expect(second).toBe(first);
    await Promise.all([first, second]);
    expect(requests).toEqual(['/primary/a.otf', '/primary/b.otf']);
  });

  it('never throws when the directory cannot be made', async () => {
    const file = join(temp(), 'a-file');
    writeFileSync(file, '');

    const result = await ensureCoverFonts({
      dir: join(file, 'under'),
      manifest: manifestFor({ 'a.otf': A }),
    });

    expect(result).toEqual({ installed: [], skipped: [], failed: ['a.otf'] });
  });
});

describe('with the cover renderer', () => {
  const FILES = ['NotoSerifSC-Regular.otf', 'NotoSerifSC-SemiBold.otf'] as const;
  const subsets = Object.fromEntries(
    FILES.map((file) => [
      file,
      readFileSync(join(here, '__fixtures__/fonts', file.replace('.otf', '.subset.otf'))),
    ]),
  );
  const zh = {
    title: '煤落委托书',
    author: null,
    series: null,
    seriesPosition: null,
    language: 'zh',
    gradient: ['#000000', '#333333'] as [string, string],
  };

  function useFontsFrom(dir: string): void {
    setFontSourcesForTest(
      Object.fromEntries(
        FILES.map((file) => [file, { path: join(dir, file), sha256: sha256(subsets[file]) }]),
      ),
    );
  }

  it('a zh render succeeds after an install, without a restart', async () => {
    const dir = temp();
    useFontsFrom(dir);
    await expect(renderDesignedCover(zh)).rejects.toMatchObject({ kind: 'fonts-pending' });

    for (const file of FILES) routes[`/primary/${file}`] = send(subsets[file]);
    await ensureCoverFonts({ dir, manifest: manifestFor(subsets) });

    await expect(renderDesignedCover(zh)).resolves.toBeInstanceOf(Buffer);
  });

  it('a fonts-pending refusal triggers a download, at most once per 5 minutes', async () => {
    useFontsFrom(temp());
    vi.useFakeTimers({ toFake: ['Date'] });
    const download = vi.fn();
    setFontsPendingHandler(atMostEvery(5 * 60_000, download));
    const refuse = () =>
      expect(loadScriptFonts('cjk-sc')).rejects.toMatchObject({ kind: 'fonts-pending' });

    await refuse();
    expect(download).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(5 * 60_000 - 1);
    await refuse();
    expect(download).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    await refuse();
    expect(download).toHaveBeenCalledTimes(2);
  });
});

describe('coverFontsDir', () => {
  const versioned = (marker: boolean) => {
    const root = temp();
    const repoRoot = join(root, 'releases', 'v9.0.0');
    mkdirSync(repoRoot, { recursive: true });
    if (marker) writeFileSync(join(root, '.current-version'), 'v9.0.0');
    return { root, repoRoot };
  };

  it('picks COVER_FONTS_DIR, then the versioned install, then the home dir', () => {
    const { root, repoRoot } = versioned(true);
    const override = temp();
    const home = temp();

    expect(coverFontsDir({ repoRoot, env: { COVER_FONTS_DIR: override }, home })).toBe(override);
    expect(coverFontsDir({ repoRoot, env: {}, home })).toBe(join(root, 'models', 'fonts'));
    expect(coverFontsDir({ repoRoot: temp(), env: {}, home })).toBe(
      join(home, '.castwright', 'cover-fonts'),
    );
  });

  it('resolves a relative COVER_FONTS_DIR against server/, not the working directory', () => {
    const repoRoot = temp();

    expect(coverFontsDir({ repoRoot, env: { COVER_FONTS_DIR: 'my-fonts' } })).toBe(
      join(repoRoot, 'server', 'my-fonts'),
    );
  });

  it('a folder named releases without the marker gets the home dir', () => {
    const { root, repoRoot } = versioned(false);
    const home = temp();

    expect(coverFontsDir({ repoRoot, env: {}, home })).toBe(
      join(home, '.castwright', 'cover-fonts'),
    );
    expect(existsSync(join(root, 'models'))).toBe(false);
  });
});
