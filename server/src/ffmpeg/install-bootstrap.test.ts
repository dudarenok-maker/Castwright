/* Plan 307 task 7 (#433) — the container's ffmpeg installer. Offline: the
   download, tar and the unpacked binaries are all fakes. */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';

const spawnSyncMock = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawnSync: spawnSyncMock,
}));

import {
  FfmpegInstallBootstrap,
  FFMPEG_ARCHIVE,
  type FfmpegInstallJob,
  type FfmpegInstallOptions,
} from './install-bootstrap.js';
import { hasLibFdkAac, _resetFfmpegCodecCache } from '../tts/mp3.js';

const ARCHIVE_BYTES = Buffer.from('not really an xz tarball, but it hashes like one');
const ARCHIVE = {
  url: 'https://example.invalid/ffmpeg.tar.xz',
  size: ARCHIVE_BYTES.length,
  sha256: createHash('sha256').update(ARCHIVE_BYTES).digest('hex'),
};
const ALL_ENCODERS =
  ' A....D libmp3lame           libmp3lame MP3 (codec mp3)\n' +
  ' A....D aac                  AAC (Advanced Audio Coding)\n' +
  ' A....D libopus              libopus Opus (codec opus)\n';

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ffmpeg-install-'));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  _resetFfmpegCodecCache();
});

/** A fake spawn: `tar` "unpacks" two binaries, a launcher prints what it is asked for. */
function fakeSpawn(encoders = ALL_ENCODERS) {
  const calls: { cmd: string; args: string[] }[] = [];
  const spawnFn = ((cmd: string, args: readonly string[]) => {
    calls.push({ cmd, args: [...args] });
    const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    if (cmd === 'tar') {
      const dest = args[args.indexOf('-C') + 1];
      mkdirSync(join(dest, 'bin'), { recursive: true });
      mkdirSync(join(dest, 'lib'), { recursive: true });
      writeFileSync(join(dest, 'bin', 'ffmpeg'), 'elf');
      writeFileSync(join(dest, 'bin', 'ffprobe'), 'elf');
    }
    setImmediate(() => {
      if (args.includes('-encoders')) {
        /* Split mid-name: a pipe chunk boundary can fall anywhere. */
        const cut = encoders.indexOf('libopus') + 3;
        child.stdout.emit('data', Buffer.from(encoders.slice(0, cut)));
        child.stdout.emit('data', Buffer.from(encoders.slice(cut)));
      }
      child.emit('close', 0);
    });
    return child;
  }) as unknown as NonNullable<FfmpegInstallOptions['spawnFn']>;
  return { spawnFn, calls };
}

const serve =
  (bytes: Buffer = ARCHIVE_BYTES): NonNullable<FfmpegInstallOptions['httpFn']> =>
  async () => ({ ok: true, status: 200, body: Readable.from([bytes]) });

function bootstrap(over: FfmpegInstallOptions = {}) {
  const spawn = fakeSpawn();
  /* Missing before the install, found on PATH once the launchers exist. */
  const installer = new FfmpegInstallBootstrap({
    homeFn: () => home,
    archive: ARCHIVE,
    httpFn: serve(),
    spawnFn: spawn.spawnFn,
    detectFn: () => existsSync(join(home, 'bin', 'ffmpeg')) && existsSync(join(home, 'bin', 'ffprobe')),
    ...over,
  });
  return { installer, calls: spawn.calls };
}

async function finish(installer: FfmpegInstallBootstrap): Promise<FfmpegInstallJob> {
  const job = installer.start();
  await vi.waitFor(() => expect(['installed', 'error']).toContain(job.status));
  return job;
}

describe('FfmpegInstallBootstrap', () => {
  it('pins the archive named in plan 307 (L9)', () => {
    expect(FFMPEG_ARCHIVE).toEqual({
      url:
        'https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-11-30-12-45/' +
        'ffmpeg-n8.1.3-1018-g945159fc5b-linux64-lgpl-shared-8.1.tar.xz',
      size: 48_784_172,
      sha256: '179ac9ed630bb93420b17fd21a4c790cf32e10e6a171ea40decff096d103f727',
    });
  });

  it('installs: downloads, unpacks, checks, then writes launchers into the bin folder', async () => {
    const { installer, calls } = bootstrap();
    const job = await finish(installer);

    expect(job.error).toBeNull();
    expect(job.status).toBe('installed');
    const dir = join(home, 'ffmpeg');
    for (const name of ['ffmpeg', 'ffprobe']) {
      expect(readFileSync(join(home, 'bin', name), 'utf8')).toBe(
        `#!/bin/sh\nLD_LIBRARY_PATH='${join(dir, 'lib')}' exec '${join(dir, 'bin', name)}' "$@"\n`,
      );
    }
    expect(existsSync(join(dir, 'bin', 'ffmpeg'))).toBe(true);
    expect(existsSync(`${dir}.partial`)).toBe(false);
    expect(existsSync(join(dir, 'ffmpeg.tar.xz'))).toBe(false);
    expect(calls[0].cmd).toBe('tar');
    expect(calls.slice(1).map((c) => c.args.join(' '))).toEqual([
      '-version',
      '-version',
      '-hide_banner -encoders',
    ]);
  });

  it('never unpacks an archive with the wrong checksum', async () => {
    const bytes = Buffer.from(ARCHIVE_BYTES);
    bytes[0] ^= 0xff;
    const { installer, calls } = bootstrap({ httpFn: serve(bytes) });
    const job = await finish(installer);

    expect(job.status).toBe('error');
    expect(job.error).toMatch(/checksum/);
    expect(calls).toEqual([]);
    expect(existsSync(join(home, 'bin', 'ffmpeg'))).toBe(false);
  });

  it('never unpacks an archive of the wrong size', async () => {
    const { installer, calls } = bootstrap({ httpFn: serve(ARCHIVE_BYTES.subarray(0, 10)) });
    const job = await finish(installer);

    expect(job.status).toBe('error');
    expect(job.error).toMatch(/10 bytes/);
    expect(calls).toEqual([]);
  });

  it('reports a network failure and names the way out', async () => {
    const { installer } = bootstrap({
      httpFn: async () => {
        throw new Error('fetch failed');
      },
    });
    const job = await finish(installer);

    expect(job.status).toBe('error');
    expect(job.error).toContain('fetch failed');
    expect(job.error).toContain('Linux ffmpeg 6 or newer');
    expect(job.error).toContain(join(home, 'bin'));
  });

  it('reports an HTTP error', async () => {
    const { installer } = bootstrap({
      httpFn: async () => ({ ok: false, status: 404, body: null }),
    });
    const job = await finish(installer);

    expect(job.status).toBe('error');
    expect(job.error).toContain('HTTP 404');
  });

  it('retries after an unfinished download by removing it first', async () => {
    const partial = join(home, 'ffmpeg.partial');
    mkdirSync(partial, { recursive: true });
    writeFileSync(join(partial, 'left-over'), 'half');
    const { installer } = bootstrap();
    const job = await finish(installer);

    expect(job.status).toBe('installed');
    expect(existsSync(join(home, 'ffmpeg', 'left-over'))).toBe(false);
  });

  it('can be started again after a failed job', async () => {
    let attempts = 0;
    const { installer } = bootstrap({
      httpFn: async (url) => {
        if (attempts++ === 0) throw new Error('fetch failed');
        return serve()(url);
      },
    });
    expect((await finish(installer)).status).toBe('error');
    expect((await finish(installer)).status).toBe('installed');
  });

  it('fails on a missing encoder and installs nothing', async () => {
    const { spawnFn } = fakeSpawn(ALL_ENCODERS.replace(/^.*libopus.*\n/m, ''));
    const { installer } = bootstrap({ spawnFn });
    const job = await finish(installer);

    expect(job.status).toBe('error');
    expect(job.error).toContain('libopus');
    expect(existsSync(join(home, 'ffmpeg'))).toBe(false);
    expect(existsSync(join(home, 'bin', 'ffmpeg'))).toBe(false);
  });

  it('short-circuits when ffmpeg is already on PATH', async () => {
    const onInstalled = vi.fn();
    const { installer, calls } = bootstrap({ detectFn: () => true, onInstalled });
    const job = await finish(installer);

    expect(job.step).toBe('Already installed.');
    expect(calls).toEqual([]);
    expect(onInstalled).toHaveBeenCalledOnce();
  });

  it('clears the cached ffmpeg codec answer after the install', async () => {
    spawnSyncMock.mockReturnValue({ status: 1, stdout: '', stderr: '' });
    expect(hasLibFdkAac()).toBe(false);
    spawnSyncMock.mockReturnValue({ status: 0, stdout: ' libfdk_aac ', stderr: '' });
    expect(hasLibFdkAac()).toBe(false); // still the cached answer

    const { installer } = bootstrap();
    await finish(installer);

    expect(hasLibFdkAac()).toBe(true);
  });
});
